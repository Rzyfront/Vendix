import { Injectable } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import {
  Order,
  OrderQuery,
  PaginatedOrdersResponse,
  OrderStats,
  RefundRecord,
  ResolveRefundPayload,
} from '../interfaces/order.interface';

/**
 * Response unwrap helper — backend `ResponseService` wraps every list/paginated
 * payload in `{success, data, pagination, meta}`. Map any envelope-shaped body
 * (`r?.data ?? r`) to a flat result so consumers receive the inner type without
 * a second `.data` access.
 */
function unwrap<T>(r: any): T {
  return (r && typeof r === 'object' && 'data' in r ? (r.data as T) : (r as T));
}

/** `correction_document_ids`: hojas de corrección que imprime esta pantalla. */
interface SavedNote {
  id: number;
  notes: string | null;
  correction_document_ids?: string[];
}

@Injectable({
  providedIn: 'root',
})
export class OrdersService {
  private readonly api_url = environment.apiUrl;

  constructor(private http: HttpClient) {}

  /**
   * Get paginated orders with filters.
   * Backend envelope: `{success, data: Order[], pagination}` → unwrapped.
   */
  getOrders(query: OrderQuery = {}): Observable<PaginatedOrdersResponse> {
    let params = new HttpParams();

    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        params = params.append(key, value.toString());
      }
    });

    return this.http
      .get<PaginatedOrdersResponse>(`${this.api_url}/store/orders`, {
        params,
      })
      .pipe(
        map((res) => unwrap<PaginatedOrdersResponse>(res)),
        catchError((error) => {
          console.error('Error fetching orders:', error);
          throw error;
        }),
      );
  }

  /**
   * Get order by ID. Backend envelope: `{success, data: Order}` → unwrapped.
   */
  getOrderById(id: number): Observable<Order> {
    return this.http.get<Order>(`${this.api_url}/store/orders/${id}`).pipe(
      map((res) => unwrap<Order>(res)),
      catchError((error) => {
        console.error('Error fetching order:', error);
        throw error;
      }),
    );
  }

  /**
   * Create a new order. Backend envelope: `{success, data: Order}` → unwrapped.
   */
  createOrder(order: Partial<Order>): Observable<Order> {
    return this.http
      .post<Order>(`${this.api_url}/store/orders`, order)
      .pipe(
        map((res) => unwrap<Order>(res)),
        catchError((error) => {
          console.error('Error creating order:', error);
          throw error;
        }),
      );
  }

  /**
   * Update an existing order. Backend envelope: `{success, data: Order}` → unwrapped.
   */
  updateOrder(id: number, order: Partial<Order>): Observable<Order> {
    return this.http
      .patch<Order>(`${this.api_url}/store/orders/${id}`, order)
      .pipe(
        map((res) => unwrap<Order>(res)),
        catchError((error) => {
          console.error('Error updating order:', error);
          throw error;
        }),
      );
  }

  /**
   * Delete an order.
   */
  deleteOrder(id: number): Observable<void> {
    return this.http.delete<void>(`${this.api_url}/store/orders/${id}`).pipe(
      catchError((error) => {
        console.error('Error deleting order:', error);
        throw error;
      }),
    );
  }

  /**
   * Get order statistics. Backend envelope: `{success, data: OrderStats}` → unwrapped.
   */
  getOrderStats(): Observable<OrderStats> {
    return this.http.get<OrderStats>(`${this.api_url}/store/orders/stats`).pipe(
      map((res) => unwrap<OrderStats>(res)),
      catchError((error) => {
        console.error('Error fetching order stats:', error);
        throw error;
      }),
    );
  }

  /**
   * Update order status. Backend envelope: `{success, data: Order}` → unwrapped.
   */
  updateOrderStatus(id: number, status: string): Observable<Order> {
    return this.http
      .patch<Order>(`${this.api_url}/store/orders/${id}/status`, {
        status,
      })
      .pipe(
        map((res) => unwrap<Order>(res)),
        catchError((error) => {
          console.error('Error updating order status:', error);
          throw error;
        }),
      );
  }

  /**
   * QUI-T9p6 — entregar un ítem desde el detalle de la orden.
   *
   * Endpoint: PATCH /api/store/orders/:orderId/flow/items/:orderItemId/deliver
   * (sin cuerpo). El seam vive en `order-flow/order-flow.service.ts:1618-1710`
   * (lina) y es idempotente por diseño: una re-entrega responde 200 sin
   * mover `delivered_at`. La primera entrega es la que ocurrió.
   *
   * Devuelve la orden actualizada con `order_items[*].delivered_at`
   * poblado para los ítems entregados. La página de detalle refresca su
   * signal `order` con esta respuesta para que el badge "Entregado" se
   * pinte sin otro roundtrip.
   */
  deliverOrderItem(orderId: number, itemId: number): Observable<Order> {
    return this.http
      .patch<Order>(
        `${this.api_url}/store/orders/${orderId}/flow/items/${itemId}/deliver`,
        {},
      )
      .pipe(
        map((res) => unwrap<Order>(res)),
        catchError((error) => {
          console.error('Error delivering order item:', error);
          throw error;
        }),
      );
  }

  /**
   * Paso 2 del plan PLAN-order-detail-cancel-item — cancelar un ítem
   * desde el detalle de la orden (mismo flujo de mesa).
   *
   * Endpoint: PATCH /api/store/orders/:orderId/flow/items/:orderItemId/cancel
   * con body `{reason, cancellation_type?}` (`reason` 3-500 chars). El seam
   * vive en `order-flow/order-flow.service.ts:cancelOrderItem` y aplica los
   * mismos guards de mesa (bloquea orden cobrada o en
   * `completed/cancelled/refunded`; ticket KDS en `pending` se cancela in-tx
   * con SSE post-commit, si avanzó queda como merma sin tocar cocina;
   * recálculo excluyendo cancelados).
   *
   * `cancellation_type` lo elige el llamador (modal "Destino del plato"):
   * `before_fire` (revierte), `after_fire_waste` (merma), `after_fire_reused`
   * (reutiliza). Si se omite, el backend decide según
   * `inventory_consumed_at_fire`. Mismo vocabulario que
   * `tables.service.ts:cancelOrderItem`.
   *
   * La respuesta trae la orden SIN los ítems proyectados (igual que deliver),
   * así que la página NO usa este payload: refresca con `refreshOrder()`
   * (patrón de `deliverItem`).
   */
  cancelOrderItem(
    orderId: number,
    itemId: number,
    body: {
      reason: string;
      cancellation_type?:
        | 'before_fire'
        | 'after_fire_waste'
        | 'after_fire_reused';
      /** QUI-1333 — unidades a cancelar (ausente = la línea entera). */
      quantity?: number;
      /** QUI-1333 — cantidad de la línea que se vio (idempotencia). */
      expected_quantity?: number;
    },
  ): Observable<Order & { kitchen_correction_document_ids?: string[]; item_cancel_stale?: boolean }> {
    return this.http
      .patch<Order>(
        `${this.api_url}/store/orders/${orderId}/flow/items/${itemId}/cancel`,
        body,
      )
      .pipe(
        map((res) => unwrap<Order & { kitchen_correction_document_ids?: string[]; item_cancel_stale?: boolean }>(res)),
        catchError((error) => {
          console.error('Error cancelling order item:', error);
          throw error;
        }),
      );
  }

  /**
   * Editar la nota de un ítem desde el detalle de la orden.
   *
   * Endpoint: PATCH /api/store/orders/:orderId/flow/items/:orderItemId/notes
   * con body `{notes}` (máx. 200; `''` o null limpia la nota). Responde
   * `{id, notes}`. 404 si el ítem no existe, 409 si está cancelado.
   */
  updateItemNotes(
    orderId: number,
    orderItemId: number,
    notes: string | null,
  ): Observable<SavedNote> {
    return this.http
      .patch<SavedNote>(
        `${this.api_url}/store/orders/${orderId}/flow/items/${orderItemId}/notes`,
        { notes },
      )
      .pipe(map((res) => unwrap<SavedNote>(res)));
  }

  /** QUI-1512 — nota general de la orden (máx. 500; null la borra). */
  updateOrderNotes(orderId: number, notes: string | null): Observable<SavedNote> {
    return this.http
      .patch<SavedNote>(`${this.api_url}/store/orders/${orderId}/flow/notes`, { notes })
      .pipe(map((res) => unwrap<SavedNote>(res)));
  }

  /**
   * Get orders by customer. Backend envelope: `{success, data: Order[], pagination}`.
   */
  getOrdersByCustomer(
    customer_id: number,
    query: OrderQuery = {},
  ): Observable<PaginatedOrdersResponse> {
    let params = new HttpParams();

    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') {
        params = params.append(key, value.toString());
      }
    });

    return this.http
      .get<PaginatedOrdersResponse>(
        `${this.api_url}/store/orders?customer_id=${customer_id}`,
        { params },
      )
      .pipe(
        map((res) => unwrap<PaginatedOrdersResponse>(res)),
        catchError((error) => {
          console.error('Error fetching customer orders:', error);
          throw error;
        }),
      );
  }

  /**
   * Manually resolve a non-terminal refund (`requested` / `pending_approval` /
   * `processing`) as `completed` or `failed` — escape hatch for the gateway
   * refund that never auto-resolved (e.g. Wompi never returned a void, or the
   * sync dispatch was retried into a stuck state).
   *
   * Endpoint: `PATCH /store/orders/:orderId/flow/refunds/:refundId/resolve`
   * (FB-03 contract). Backend enforces:
   *  - ownership: `refund.order_id === :orderId` AND same store (scoped lookup)
   *  - state: refund must not be terminal (ERR-01 / 409 otherwise)
   *  - payload: `resolution_notes` non-empty after trim (ERR-03 / 422)
   *  - permission: `store:orders:order_flow:create` + `owner|admin` role
   *
   * Backend response is `{success, data: RefundRecord}` — unwrapped here so
   * the order-details modal can refresh the local refund state from the
   * returned row (which carries `resolved_by_user_id` / `resolution_notes`).
   */
  resolveRefund(
    orderId: string,
    refundId: string,
    payload: ResolveRefundPayload,
  ): Observable<RefundRecord> {
    const url = `${this.api_url}/store/orders/${orderId}/flow/refunds/${refundId}/resolve`;
    return this.http.patch<RefundRecord>(url, payload).pipe(
      map((res) => unwrap<RefundRecord>(res)),
      catchError((error) => {
        console.error('Error resolving refund:', error);
        throw error;
      }),
    );
  }

  /** Vuelve a pedirle a la pasarela el dinero de una venta ya cancelada. */
  retryGatewayRefund(orderId: string, refundId: string): Observable<RefundRecord> {
    const url = `${this.api_url}/store/orders/${orderId}/flow/refunds/${refundId}/retry-gateway`;
    return this.http.post<RefundRecord>(url, {}).pipe(map((res) => unwrap<RefundRecord>(res)));
  }
}
