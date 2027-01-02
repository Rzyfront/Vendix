import { Injectable, inject } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import { catchError, map } from 'rxjs/operators';
import { throwError, of } from 'rxjs';
import { tap, shareReplay } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import { StoreContextService } from '../../../../../core/services/store-context.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import {
  StoreScopedCache,
  activeStoreId,
} from '../../../../../core/utils/store-scoped-cache';
import { STORE_TIMEZONE } from '../../../../../shared/services/store-timezone.token';
import { currentStoreDay } from '../../../../../shared/utils/date.util';
import { LAST_24H_RANGE, parseOrderDateRange } from '../utils/order-date-range.util';
import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  Order,
  OrderFilterSelection,
  OrderQuery,
  PaginatedOrdersResponse,
  OrderStats,
  OrderState,
  CreateOrderDto,
  CreateOrderItemDto,
  UpdateOrderStatusDto,
  PayOrderDto,
  PayOrderResponse,
  OnlineAbonoStatus,
  AddiLateAnswer,
  ShipOrderDto,
  DeliverOrderDto,
  CancelOrderDto,
  CancellationPreview,
  CancellationRetentionResult,
  ReactivateOrderDto,
  ReactivateOrderResult,
  RefundOrderDto,
  CreateRefundRequest,
  CreateReturnDecisionRequest,
  ReturnDecisionRecord,
  ReturnDecisionResult,
  ReturnOptions,
  RefundCalculationResult,
  RefundRecord,
  MoneyRefundOptions,
  MoneyRefundPreview,
  CreateMoneyRefundRequest,
  RefundTicketResponse,
  RefundCoverageResult,
  FastTrackOrderDto,
  AssignShippingMethodDto,
  OrderTimelineResponse,
  ItemChangesDto,
  ItemChangesPreview,
  ItemChangesApplyResult,
  CreditSurplusOptions,
  CreditSurplusResult,
} from '../interfaces/order.interface';

/**
 * Payload para crear una dirección store-side (`POST /store/addresses`).
 * Usa los nombres del DTO del backend (`address_line_1`, `state`, `country`),
 * que el service backend mapea a las columnas `address_line1`/`state_province`/`country_code`.
 */
export interface CreateAddressPayload {
  address_line_1: string;
  address_line_2?: string;
  city: string;
  state: string;
  postal_code?: string;
  country: string;
  /**
   * Código DANE (Divipola, 5 dígitos) del municipio. Se persiste en
   * `addresses.municipality_code` y el emisor de factura electrónica lo lee
   * para el bloque `cac:Address/cac:CountrySubentity/cbc:CityName`.
   */
  municipality_code?: string;
  type?: string;
  customer_id?: number;
  delivery_instructions?: string;
}

/**
 * Payload para editar una dirección store-side (`PATCH /store/addresses/:id`).
 * `UpdateAddressDto = PartialType(CreateAddressDto)` en el backend: todas las
 * claves son opcionales. Mismas claves que `CreateAddressPayload` salvo
 * `customer_id` (no se muta al editar) y `delivery_instructions` (la dirección
 * de envío no las expone en el editor — viven en la orden). `latitude`/`longitude`
 * van como `string` porque el DTO backend usa `@IsString() @IsLatLong()`.
 * `phone_number` NO está en el DTO (vive en la columna Prisma pero el backend
 * no lo expone para escritura), así que se omite aquí.
 */
/**
 * Decisión de cocina al cancelar una orden con ítems ya disparados
 * (`POST /store/orders/:id/flow/cancel`). Contrato fijado con el backend:
 *  - `reuse`: revierte el insumo al stock con movimiento marcado
 *    REUSO-INSUMO; rehacer NO consume de nuevo.
 *  - `waste`: el insumo queda consumido como merma y el ticket se cancela;
 *    rehacer SÍ consume insumos nuevos.
 * Requerido solo cuando la orden tiene ítems avanzados en KDS
 * (`in_preparation` / `ready` / `delivered`); el backend responde 422 sin él.
 */
export type KitchenDisposition = 'reuse' | 'waste';

/** Release #1134 (S6) — the choice for ONE completed production order of the sale. */
export interface ProductionDispositionChoice {
  production_order_id: number;
  disposition: 'release' | 'waste';
}

/** One completed production order the cancel modal asks about (`production_cancel_items`). */
export interface ProductionCancelItem {
  production_order_id: number;
  order_number: string | null;
  product_name: string | null;
  suggestion: 'release' | 'waste';
}

/** Cancel response: the order plus non-blocking warnings (S1). */
export type FlowCancelOrderResult = Order & {
  warnings?: string[];
  /** QUI-1015 — null/ausente cuando no se retuvo nada. */
  retention?: CancellationRetentionResult | null;
};

/**
 * Body de `POST /store/orders/:id/flow/cancel`. Extiende `CancelOrderDto`
 * (vive en `order.interface.ts`, fuera del alcance de este cambio) con la
 * decisión de cocina opcional. Se declara aquí —junto a su único
 * consumidor `flowCancelOrder`— para no tocar el archivo de interfaces.
 */
export interface FlowCancelOrderDto extends CancelOrderDto {
  kitchenDisposition?: KitchenDisposition;
  /** QUI-995 — finished sale production: release to stock or write off as waste. Omitted → release. */
  productionDisposition?: 'release' | 'waste';
  /** Release #1134 (S6) — one choice per completed production order of the sale. */
  productionDispositions?: ProductionDispositionChoice[];
  /** cod-auto-invoicing S5 — emit the TOTAL credit note before cancelling. */
  issueCreditNote?: boolean;
}

/**
 * B5 — Acción de reparación de `POST /store/orders/:id/shipping-tax/repair`.
 * Espejo de `RepairShippingTaxAction` en el backend
 * (`orders/dto/repair-shipping-tax.dto.ts`), declarado aquí para no tocar
 * `order.interface.ts` fuera del alcance de este cambio.
 */
export type RepairShippingTaxAction = 'complete_rate' | 'clear';

/** Copia del impuesto del envío tal como queda tras la reparación. */
export interface RepairedShippingTaxCopy {
  shipping_tax_rate_id: number | null;
  shipping_tax_name: string | null;
  shipping_tax_type: string | null;
  shipping_tax_rate: number | null;
  shipping_tax_amount: number;
}

/** Espejo de `RepairShippingTaxResult` (backend). */
export interface RepairShippingTaxResult {
  order_id: number;
  action: RepairShippingTaxAction;
  shipping_tax: RepairedShippingTaxCopy;
  /** Eco de lectura: la reparación nunca los modifica. */
  shipping_cost: number;
  grand_total: number;
}

export interface UpdateAddressPayload {
  address_line_1?: string;
  address_line_2?: string;
  city?: string;
  state?: string;
  postal_code?: string;
  country?: string;
  municipality_code?: string;
  type?: string;
  is_primary?: boolean;
  latitude?: string;
  longitude?: string;
}

/**
 * Stats cards cache, one entry per store and emptied on every store switch
 * (QUI-1021): the backend resolves the store from the session, so the URL
 * alone does not say whose stats a response holds.
 */
const storeOrdersStatsCache = new StoreScopedCache<OrderStats>(30_000);

@Injectable({
  providedIn: 'root',
})
export class StoreOrdersService {
  private readonly apiUrl = environment.apiUrl;
  private readonly authFacade = inject(AuthFacade);
  private readonly storeTimezone = inject(STORE_TIMEZONE);

  constructor(
    private http: HttpClient,
    private storeContextService: StoreContextService,
  ) {}

  /**
   * Construye parámetros URL manejando arrays y objetos complejos
   */
  private buildQueryParams(query: OrderQuery): URLSearchParams {
    const params = new URLSearchParams();

    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== null) {
        if (Array.isArray(value)) {
          // Manejar arrays: status[]=pending&status[]=confirmed
          value.forEach((item) => params.append(key, item.toString()));
        } else if (key === 'date_range' && value) {
          // Manejar rangos de fecha predefinidos
          this.handleDateRange(value, params);
        } else {
          // Manejar valores simples
          params.append(key, value.toString());
        }
      }
    });

    return params;
  }

  /**
   * Período elegido → días (u horas) de la TIENDA; el servidor los lee en su
   * zona horaria e incluye completo el último día o minuto.
   */
  private handleDateRange(dateRange: string, params: URLSearchParams): void {
    const tz = this.storeTimezone();
    const range = parseOrderDateRange(dateRange, currentStoreDay(tz), tz);
    if (!range) return; // Período no reconocido: no se filtra por fecha.
    if (range.start_date) params.append('date_from', range.start_date);
    // «24H» llega hasta ahora: sin tope, un equipo con el reloj atrasado no
    // esconde las órdenes que acaban de entrar.
    if (range.end_date && dateRange !== LAST_24H_RANGE) params.append('date_to', range.end_date);
  }

  getOrders(query: OrderQuery = {}): Observable<PaginatedOrdersResponse> {
    const params = this.buildQueryParams(query);
    const url = `${this.apiUrl}/store/orders?${params.toString()}`;

    return this.http.get<PaginatedOrdersResponse>(url).pipe(
      catchError((error) => {
        console.error('Error fetching orders:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  getOrderStats(): Observable<OrderStats> {
    const storeId = activeStoreId(this.authFacade);
    const cached = storeOrdersStatsCache.get(storeId);
    if (cached) {
      return cached;
    }

    const url = `${this.apiUrl}/store/orders/stats`;
    const observable$ = this.http.get<OrderStats>(url).pipe(
      shareReplay({ bufferSize: 1, refCount: false }),
      tap(() => storeOrdersStatsCache.touch(storeId)),
      catchError((error) => {
        console.error('Error fetching order stats:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );

    storeOrdersStatsCache.set(storeId, observable$);

    return observable$;
  }

  getOrderById(orderId: string): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}`;

    // CP-POS-CREAR-EDITAR-COBRAR-001 — F.2 · Round 2 MAJOR.
    // Backend wraps successful responses in `{ success, data, message }`
    // via `ResponseService.success`, so a raw `this.http.get<Order>` left
    // every consumer reading `result.id` and getting `undefined`.
    //
    // Round 3 — F.14 / F.15 follow-up. `r?.data ?? r` is ambiguous: if the
    // backend returns `{ success: true, data: undefined, message: ... }`
    // (interceptor stripped `data`, mock backend, partial response), the
    // fallback returned the envelope itself, which then was cast as
    // `Order` and spread across `this.order.set(...)`, leaving every
    // order field undefined and the page rendering as "Orden #undefined
    // • Tienda: undefined • Subtotal $0". We now detect the envelope
    // shape explicitly: when `success === true` we demand `data` to be
    // an object; otherwise we surface a hard error rather than return a
    // shape-cast envelope as a fake Order.
    return this.http.get<any>(url).pipe(
      map((r) => {
        if (r && typeof r === 'object' && 'success' in r) {
          // Envelope shape — must contain `data` for a 200 OK.
          if (r.success === true) {
            if (r.data && typeof r.data === 'object') return r.data as Order;
            // success:true but data missing — backend bug or partial
            // response. Fail loud so the page shows the error UI rather
            // than silently rendering "Orden #undefined".
            throw new Error(
              'orders.getOrderById: envelope {success:true} returned without data',
            );
          }
          // success:false — let the catchError branch format the message.
          throw new Error(
            (r as any).message || 'orders.getOrderById: envelope reported failure',
          );
        }
        // No envelope — backend returned the Order directly.
        return r as Order;
      }),
      catchError((error) => {
        console.error('Error fetching order:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  /**
   * order-truth-and-invoice-tz plan, Step 7 — the backend now forks:
   * `{legacy:false, events: OrderEvent[]}` for an order with `order_events`
   * rows, `{legacy:true, events: <raw audit_logs>}` for one without (fallback,
   * rendered exactly as before). This unwraps the `{success, data}` envelope
   * and defensively falls back to `{legacy:true, events:[]}` for any other
   * shape (envelope-unwrap failure, network error), matching the old
   * fail-open behaviour of returning an empty history instead of crashing
   * the order detail page.
   */
  getOrderTimeline(orderId: string): Observable<OrderTimelineResponse> {
    const url = `${this.apiUrl}/store/orders/${orderId}/timeline`;

    return this.http.get<any>(url).pipe(
      map((r) => {
        const body = r && typeof r === 'object' && 'data' in r ? r.data : r;
        if (body && typeof body === 'object' && Array.isArray(body.events)) {
          return {
            legacy: body.legacy !== false,
            events: body.events,
          } as OrderTimelineResponse;
        }
        // Defensive: a bare array is the pre-fork legacy shape.
        if (Array.isArray(body)) {
          return { legacy: true, events: body } as OrderTimelineResponse;
        }
        return { legacy: true, events: [] } as OrderTimelineResponse;
      }),
      catchError((error) => {
        console.error('Error fetching order timeline:', error);
        // CP-POS-SVC-PERF-001 — never propagate as fatal: order detail
        // must render even when the timeline endpoint fails. The page
        // shows an empty history instead of a full crash.
        return of({ legacy: true, events: [] } as OrderTimelineResponse);
      }),
    );
  }

  /** QUI-1284 — corrige quién vendió la orden (`PATCH store/orders/:id/seller`). */
  updateSeller(orderId: string, sellerUserId: number): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}/seller`;
    return this.http.patch<any>(url, { seller_user_id: sellerUserId }).pipe(
      map((r) => (r?.data ?? r) as Order),
      catchError((error) => {
        console.error('Error updating order seller:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  updateOrderStatus(
    orderId: string,
    status: OrderState,
    reason?: string,
  ): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}`;
    const body = reason ? { state: status, reason } : { state: status };

    return this.http.patch<Order>(url, body).pipe(
      catchError((error) => {
        console.error('Error updating order status:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  /**
   * Crear una nueva orden
   */
  createOrder(order: CreateOrderDto): Observable<Order> {
    const url = `${this.apiUrl}/store/orders`;

    return this.http.post<Order>(url, order).pipe(
      catchError((error) => {
        console.error('Error creating order:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  /**
   * Actualizar estado de orden con DTO extendido
   */
  updateOrderStatusExtended(
    orderId: string,
    update: UpdateOrderStatusDto,
  ): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}`;

    return this.http.patch<Order>(url, { state: update.status }).pipe(
      catchError((error) => {
        console.error('Error updating order status:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  /**
   * Paso 5 — cambia el titular de la orden vía el PATCH del backend.
   * `UpdateOrderDto extends PartialType(CreateOrderDto)` expone `customer_id`
   * y `customer_alias`; el XOR lo impone el CHECK de BD, así que al asignar
   * un titular real se limpia el alias. Desempaqueta `ResponseService`.
   */
  /** PATCH the order holder; `null` returns the order to Consumidor final. */
  updateOrderCustomer(
    orderId: string,
    customerId: number | null,
  ): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}`;

    return this.http
      .patch<any>(url, { customer_id: customerId, customer_alias: null })
      .pipe(
        map((r) => (r?.data ?? r) as Order),
        catchError((error) => {
          console.error('Error updating order customer:', error);
          return throwError(() => this.buildApiError(error));
        }),
      );
  }

  /**
   * Eliminar una orden
   */
  deleteOrder(orderId: string): Observable<void> {
    const url = `${this.apiUrl}/store/orders/${orderId}`;

    return this.http.delete<void>(url).pipe(
      catchError((error) => {
        console.error('Error deleting order:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  /** QUI-1412 — exactamente las órdenes del filtro, sin paginar. */
  getFilterSelection(query: OrderQuery): Observable<OrderFilterSelection> {
    const params = this.buildQueryParams(query);
    return this.http
      .get<{ data: OrderFilterSelection }>(
        `${this.apiUrl}/store/orders/bulk/selection?${params.toString()}`,
      )
      .pipe(map((res) => res.data));
  }

  /**
   * Excel de las órdenes con los mismos filtros de la lista. El error llega sin
   * traducir: `ReportDownloadService` lee el motivo del archivo de respuesta.
   */
  exportOrders(query: OrderQuery = {}): Observable<Blob> {
    const params = this.buildQueryParams(query);
    const url = `${this.apiUrl}/store/orders/export?${params.toString()}`;

    return this.http.get(url, { responseType: 'blob' });
  }

  /**
   * Normalize an HTTP/RxJS error into a typed shape callers can branch on.
   *
   * CP-POS-CREAR-EDITAR-COBRAR-001 / B.3 + vendix-error-handling:
   * previous implementation returned only a string, dropping `error_code`
   * and `details` on the floor. POS callers now need to distinguish
   * `POS_CUSTOMER_REQUIRED_001`, `POS_STOCK_INSUFFICIENT_001`,
   * `ORD_EDIT_STATE_CHANGED_001`, etc., without parsing free-form messages.
   *
   * Delegates to `parseApiError` (shared utility) so the user-facing copy
   * follows the same `ERROR_MESSAGES` catalog as the rest of the frontend,
   * including the `details.blockers[]` short-circuit for fiscal validators.
   */
  extractApiError(error: unknown): {
    message: string;
    errorCode: string | null;
    details: unknown;
    devMessage: string | null;
  } {
    const parsed = parseApiError(error);
    return {
      message: parsed.userMessage,
      errorCode: parsed.errorCode,
      details: parsed.details,
      devMessage: parsed.devMessage,
    };
  }

  /**
   * Backward-compatible string extractor.
   *
   * Existing call sites use `extractErrorMessage(err)` and immediately build
   * an `Error(message)` in the catch handler. To avoid a wide refactor that
   * touches callers outside this file, keep this method returning a string
   * but route it through `parseApiError` so it picks up the same UX copy
   * (`ERROR_MESSAGES[error_code]`, blockers, presentable backend messages).
   *
   * New code that needs `error_code` should call {@link extractApiError}
   * directly.
   */
  private extractErrorMessage(error: unknown): string {
    return this.extractApiError(error).message;
  }

  /**
   * Build an `Error` whose message is the UX-safe copy and whose
   * `errorCode` / `details` properties are the typed backend code and
   * payload. Use inside `catchError` so the caller can branch on
   * `error.errorCode === 'POS_CUSTOMER_REQUIRED_001'` etc.
   */
  private buildApiError(error: unknown): Error {
    const { message, errorCode, details, devMessage } = this.extractApiError(error);
    const wrapped = new Error(message) as Error & {
      errorCode: string | null;
      details: unknown;
      devMessage: string | null;
    };
    wrapped.errorCode = errorCode;
    wrapped.details = details;
    wrapped.devMessage = devMessage;
    (wrapped as any).cause = error;
    return wrapped;
  }

  /**
   * El backend puede responder 200 con `{success:false}` (envelope legado).
   * Nunca debe verse como éxito: se convierte en el mismo error tipado que
   * produce `buildApiError`, para que `extractApiErrorMessage` saque el mensaje.
   * Se mantiene a propósito: el dueño pidió tratar `success:false` como error, nunca como éxito.
   */
  private unwrapOrThrow<T>(response: any): T {
    if (response && typeof response === 'object' && response.success === false) {
      throw this.buildApiError({
        error: response,
        status: response.statusCode ?? 400,
      });
    }
    return (response?.data ?? response) as T;
  }

  // ── Order Flow Methods ──────────────────────────────────────

  getValidTransitions(orderId: string): Observable<OrderState[]> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/transitions`;
    return this.http.get<any>(url).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error fetching valid transitions:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  flowPayOrder(orderId: string, dto: PayOrderDto): Observable<PayOrderResponse> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/pay`;
    return this.http.post<any>(url, dto).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error processing payment:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  flowCreditPayment(orderId: string, dto: PayOrderDto): Observable<PayOrderResponse> {
    return this.http.post<any>(
      `${this.apiUrl}/store/orders/${orderId}/flow/credit-payment`,
      dto,
    ).pipe(
      map((response: any) => response.data || response),
      catchError((error) => throwError(() => this.buildApiError(error))),
    );
  }

  /** QUI-1287 — consulta en Wompi el pago en línea de un abono y aplica su estado. */
  verifyOnlineAbono(paymentId: number): Observable<OnlineAbonoStatus> {
    return this.postOnlineAbono('confirm-wompi-payment', paymentId);
  }

  /** QUI-1287 — descarta el pago en línea pendiente de un abono y libera su monto. */
  discardOnlineAbono(paymentId: number): Observable<OnlineAbonoStatus> {
    return this.postOnlineAbono('discard-wompi-payment', paymentId);
  }

  /** Pide imprimir el ticket de un cobro. `false`: otro equipo ya lo está sacando. */
  claimSaleTicket(orderId: number, payments: string, accountId?: number | null): Observable<boolean> {
    return this.http
      .post<{ data?: { claimed?: boolean } }>(`${this.apiUrl}/store/orders/${orderId}/sale-ticket/claim`, {
        payments,
        ...(accountId && { account_id: accountId }),
      })
      .pipe(map((response) => response.data?.claimed !== false));
  }

  /** QUI-1406 — cómo quedó una compra que Addi aprobó tarde y no confirmó haber cancelado. */
  answerAddiLatePayment(
    paymentId: number,
    answer: AddiLateAnswer,
  ): Observable<{ status: string; message: string; payment_applied?: boolean }> {
    return this.http
      .post<any>(`${this.apiUrl}/store/payments/addi/late-payment/${paymentId}`, { answer })
      .pipe(
        map((response: any) => response.data || response),
        catchError((error) => throwError(() => this.buildApiError(error))),
      );
  }

  private postOnlineAbono(action: string, paymentId: number): Observable<OnlineAbonoStatus> {
    return this.http
      .post<any>(`${this.apiUrl}/store/payments/credit/${action}/${paymentId}`, {})
      .pipe(
        map((response: any) => response.data || response),
        catchError((error) => throwError(() => this.buildApiError(error))),
      );
  }

  /** QUI-1360 — sobrante de un pago en línea y las ventas a las que se puede abonar. */
  getCreditSurplus(paymentId: number): Observable<CreditSurplusOptions> {
    return this.http.get<any>(this.surplusUrl(paymentId)).pipe(
      map((response: any) => response.data || response),
      catchError((error) => throwError(() => this.buildApiError(error))),
    );
  }

  returnCreditSurplus(
    paymentId: number,
    dto: { amount: number; method: 'cash' | 'bank_transfer'; reference?: string },
  ): Observable<CreditSurplusResult> {
    return this.postSurplus(`${this.surplusUrl(paymentId)}/return`, dto);
  }

  applyCreditSurplus(
    paymentId: number,
    dto: { amount: number; accounts_receivable_id: number },
  ): Observable<CreditSurplusResult> {
    return this.postSurplus(`${this.surplusUrl(paymentId)}/apply`, dto);
  }

  private surplusUrl(paymentId: number): string {
    return `${this.apiUrl}/store/accounts-receivable/surplus/${paymentId}`;
  }

  private postSurplus(url: string, dto: object): Observable<CreditSurplusResult> {
    return this.http.post<any>(url, dto).pipe(
      map((response: any) => response.data || response),
      catchError((error) => throwError(() => this.buildApiError(error))),
    );
  }

  flowForgiveInstallment(orderId: string, installmentId: number): Observable<any> {
    return this.http.post<any>(
      `${this.apiUrl}/store/orders/${orderId}/flow/installments/${installmentId}/forgive`,
      {},
    ).pipe(
      map((response: any) => response.data || response),
      catchError((error) => throwError(() => error)),
    );
  }

  flowShipOrder(orderId: string, dto: ShipOrderDto): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/ship`;
    return this.http.post<any>(url, dto).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error shipping order:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  flowDeliverOrder(orderId: string, dto: DeliverOrderDto): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/deliver`;
    return this.http.post<any>(url, dto).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error delivering order:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  /**
   * `payment_confirmation_applied: false`: el pago ya estaba confirmado.
   * `payment_collected: false`: la orden avanzó sin recibir dinero, que ya estaba.
   */
  flowConfirmPayment(
    orderId: string,
  ): Observable<Order & { payment_confirmation_applied?: boolean; payment_collected?: boolean }> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/confirm-payment`;
    return this.http.post<any>(url, {}).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error confirming payment:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  flowConfirmDelivery(orderId: string): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/confirm-delivery`;
    return this.http.post<any>(url, {}).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error confirming delivery:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  flowCancelPayment(orderId: string, dto?: { reason?: string }): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/cancel-payment`;
    return this.http.post<any>(url, dto || {}).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error cancelling payment:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  assignShippingMethod(orderId: string, dto: AssignShippingMethodDto): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}/shipping`;
    return this.http.patch<Order>(url, dto).pipe(
      catchError((error) => {
        console.error('Error assigning shipping method:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  /**
   * POST /store/orders/:id/flow/fast-track
   * Executes pay (optional) + ship + deliver + finish in a single call.
   * `payment_applied: false`: this call collected nothing (the order was already paid).
   * `shipped_now`: this call shipped it.
   */
  flowFastTrack(
    orderId: string,
    dto: FastTrackOrderDto,
  ): Observable<Order & { payment_applied?: boolean; shipped_now?: boolean }> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/fast-track`;
    return this.http.post<any>(url, dto).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error fast-tracking order:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  getAvailableActions(orderId: string): Observable<any[]> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/available-actions`;

    return this.http.get<any[]>(url).pipe(
      catchError((error) => {
        console.error('Error fetching available actions:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  /** @deprecated Usar `applyItemChanges` (cambios por diferencias, QUI-650). */
  updateOrderItems(orderId: string, dto: any): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}/items`;
    return this.http.put<any>(url, dto).pipe(
      map((r) => this.unwrapOrThrow<Order>(r)),
      catchError((error) => {
        console.error('Error updating order items:', error);
        return throwError(() => this.asApiError(error));
      }),
    );
  }

  /**
   * QUI-650 — vista previa por diferencias de un cambio de productos.
   * `POST /store/orders/:id/flow/items/changes/preview`.
   */
  previewItemChanges(orderId: number | string, dto: ItemChangesDto): Observable<ItemChangesPreview> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/items/changes/preview`;
    return this.http.post<any>(url, dto).pipe(
      map((r) => this.unwrapOrThrow<ItemChangesPreview>(r)),
      catchError((error) => {
        console.error('Error previewing item changes:', error);
        return throwError(() => this.asApiError(error));
      }),
    );
  }

  /**
   * QUI-650 — aplica el change-set (solo diferencias) en una transacción.
   * `POST /store/orders/:id/flow/items/changes`.
   */
  applyItemChanges(orderId: number | string, dto: ItemChangesDto): Observable<ItemChangesApplyResult> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/items/changes`;
    return this.http.post<any>(url, dto).pipe(
      map((r) => {
        const data = this.unwrapOrThrow<ItemChangesApplyResult>(r);
        if (!data || typeof data !== 'object' || (!data.order && !data.reload_required)) {
          throw this.buildApiError({
            error: { message: 'Respuesta inválida al guardar los cambios' },
            status: 502,
          });
        }
        return data;
      }),
      catchError((error) => {
        console.error('Error applying item changes:', error);
        return throwError(() => this.asApiError(error));
      }),
    );
  }

  /** Evita doble envoltura si el error ya fue normalizado por `unwrapOrThrow`. */
  private asApiError(error: unknown): Error {
    return error instanceof Error && 'errorCode' in error ? error : this.buildApiError(error);
  }

  /**
   * Phase D.1 / D.2 — `PUT /store/orders/:id/editor`.
   *
   * Thin wrapper around the editor endpoint. The full DTO is shaped by the
   * caller (the POS editor builds the payload from the cart state). The
   * response is the canonical `Order`, which the parent then uses as the
   * source of truth for the subsequent `flow/pay` charge.
   *
   * Errors are normalized through {@link buildApiError} so the cashier
   * surfaces `errorCode` / `details` instead of raw HTTP text.
   */
  updateOrderFromEditor(orderId: string, dto: any): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}/editor`;
    return this.http.put<any>(url, dto).pipe(
      map((r) => this.unwrapOrThrow<Order>(r)),
      catchError((error) => {
        console.error('Error updating order via editor endpoint:', error);
        return throwError(() => this.asApiError(error));
      }),
    );
  }

  /**
   * PATCH /api/store/orders/:id/coupon
   *
   * Applies, replaces, or removes a coupon (or promotion code) on an existing
   * unpaid order without recreating items or releasing stock reservations.
   */
  applyOrderCoupon(
    orderId: string | number,
    couponCode: string | null,
  ): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}/coupon`;
    return this.http.patch<any>(url, { coupon_code: couponCode }).pipe(
      map((r) => this.unwrapOrThrow<Order>(r)),
      catchError((error) => {
        console.error('Error applying/removing order coupon:', error);
        return throwError(() => this.asApiError(error));
      }),
    );
  }

  /** QUI-1015 — vista previa de la retención del anticipo al cancelar. */
  getCancellationPreview(orderId: string | number): Observable<CancellationPreview> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/cancellation-preview`;
    return this.http.get<any>(url).pipe(map((r) => (r.data || r) as CancellationPreview));
  }

  flowCancelOrder(orderId: string, dto: FlowCancelOrderDto): Observable<FlowCancelOrderResult> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/cancel`;
    return this.http.post<any>(url, dto).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error cancelling order:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  flowReactivateOrder(orderId: string, dto: ReactivateOrderDto): Observable<ReactivateOrderResult> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/reactivate`;
    return this.http.post<any>(url, dto).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error reactivating order:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  flowRefundOrder(orderId: string, dto: RefundOrderDto): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/refund`;
    return this.http.post<any>(url, dto).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error refunding order:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  // ── Professional Refund Flow ──────────────────────────────

  previewRefund(orderId: string, dto: CreateRefundRequest): Observable<RefundCalculationResult> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/refund/preview`;
    return this.http.post<any>(url, dto).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error previewing refund:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  // REFUND OVERHAUL — returns the refund methods the store can actually
  // execute for a given order (processor configured, cash register open,
  // bank accounts present, always store_credit). Backend drives this via
  // RefundMethodsService; the modal renders the dropdown from this response.
  getAvailableRefundMethods(orderId: string): Observable<{
    methods: {
      value: 'original_payment' | 'cash' | 'bank_transfer' | 'store_credit';
      label: string;
      icon: string;
      available: boolean;
      reason_unavailable?: string;
    }[];
    bank_accounts: { id: number; label: string }[];
  }> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/refund/available-methods`;
    return this.http.get<any>(url).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error fetching available refund methods:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  createRefund(orderId: string, dto: CreateRefundRequest): Observable<any> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/refund`;
    return this.http.post<any>(url, dto).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error creating refund:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  // ── QUI-1397 — devolver dinero sin que vuelva el producto ──

  getMoneyRefundOptions(orderId: string): Observable<MoneyRefundOptions> {
    return this.unwrap(
      this.http.get<any>(`${this.apiUrl}/store/orders/${orderId}/flow/refund/money`),
    );
  }

  previewMoneyRefund(
    orderId: string,
    dto: { amount: number; payment_id: number },
  ): Observable<MoneyRefundPreview> {
    return this.unwrap(
      this.http.post<any>(`${this.apiUrl}/store/orders/${orderId}/flow/refund/money/preview`, dto),
    );
  }

  /**
   * `pending`: la pasarela todavía no confirma. `left_owed`: el descuento ya no cabía.
   * `wallet_credited: false`: el saldo no entró a la billetera. `cash_movement` en
   * `pending`: la salida todavía no está en la caja.
   */
  refundMoney(
    orderId: string,
    dto: CreateMoneyRefundRequest,
  ): Observable<{
    pending?: boolean;
    left_owed?: boolean;
    message?: string | null;
    wallet_credited?: boolean;
    cash_movement?: { status: string };
  }> {
    return this.unwrap(
      this.http.post<any>(`${this.apiUrl}/store/orders/${orderId}/flow/refund/money`, dto),
    );
  }

  markRefundAsDiscount(
    orderId: string,
    refundId: number,
    reason: string,
  ): Observable<{ refund_id: number; discount: number; accounting_review?: boolean }> {
    return this.unwrap(
      this.http.patch<any>(
        `${this.apiUrl}/store/orders/${orderId}/flow/refunds/${refundId}/discount`,
        { reason },
      ),
    );
  }

  // ── QUI-1402 — qué se hace con cada producto devuelto ──

  getReturnOptions(orderId: string): Observable<ReturnOptions> {
    return this.unwrap(this.http.get<any>(`${this.apiUrl}/store/orders/${orderId}/flow/returns`));
  }

  getReturnDecisions(orderId: string): Observable<ReturnDecisionRecord[]> {
    return this.unwrap(
      this.http.get<any>(`${this.apiUrl}/store/orders/${orderId}/flow/returns/decisions`),
    );
  }

  decideReturn(
    orderId: string,
    dto: CreateReturnDecisionRequest,
  ): Observable<ReturnDecisionResult> {
    return this.unwrap(
      this.http.post<any>(`${this.apiUrl}/store/orders/${orderId}/flow/returns`, dto),
    );
  }

  deliverReplacement(
    orderId: string,
    decisionId: number,
    replacement_serial_ids: number[] = [],
  ): Observable<ReturnDecisionRecord[]> {
    return this.unwrap(
      this.http.post<any>(
        `${this.apiUrl}/store/orders/${orderId}/flow/returns/${decisionId}/deliver`,
        { replacement_serial_ids },
      ),
    );
  }

  cancelReplacement(orderId: string, decisionId: number): Observable<ReturnDecisionRecord[]> {
    return this.unwrap(
      this.http.post<any>(
        `${this.apiUrl}/store/orders/${orderId}/flow/returns/${decisionId}/cancel`,
        {},
      ),
    );
  }

  private unwrap<T>(request: Observable<any>): Observable<T> {
    return request.pipe(
      map((r) => (r.data || r) as T),
      catchError((error) => throwError(() => this.buildApiError(error))),
    );
  }

  getOrderRefunds(orderId: string): Observable<RefundRecord[]> {
    const url = `${this.apiUrl}/store/orders/${orderId}/refunds`;
    return this.http.get<any>(url).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error fetching order refunds:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  /** QUI-1300 — tiquete impreso individual de un reembolso (58 mm / 80 mm). */
  getRefundTicket(
    orderId: string,
    refundId: number,
    format?: 'thermal_58' | 'thermal_80',
  ): Observable<RefundTicketResponse> {
    const query = format ? `?format=${format}` : '';
    const url = `${this.apiUrl}/store/orders/${orderId}/refunds/${refundId}/ticket${query}`;
    return this.http.get<any>(url).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error fetching refund ticket:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  // CP-REFUND-FLOW-REDESIGN paso 7 (consumido en paso 8) — cobertura
  // refund↔NC por línea + aviso FE. El detalle la usa para badges de línea,
  // guardas de saldo y el banner FE→NC; si falla, la página degrada al cruce
  // local `orderRefunds().refund_items` (ver `lineRefundInfo`).
  getRefundCoverage(orderId: string): Observable<RefundCoverageResult> {
    const url = `${this.apiUrl}/store/orders/${orderId}/flow/refund/coverage`;
    return this.http.get<any>(url).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error fetching refund coverage:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  /**
   * Invalida el caché de estadísticas
   * Útil después de crear/editar/eliminar órdenes
   */
  invalidateCache(): void {
    storeOrdersStatsCache.clear();
  }

  getPaymentReceiptUrl(
    orderId: string | number,
    paymentId: number,
  ): Observable<{
    url: string;
    /** QUI-1197: firmada para descargar (Content-Disposition: attachment). */
    download_url?: string;
    expires_at: string;
    content_type?: string | null;
    uploaded_at?: string | null;
    uploaded_by?: string | null;
  }> {
    const url = `${this.apiUrl}/store/orders/${orderId}/payments/${paymentId}/receipt-url`;
    return this.http.get<any>(url).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error fetching payment receipt URL:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  // ── Dirección de envío (captura en página) ────────────────

  /**
   * POST /store/addresses
   * Crea una dirección; si trae `customer_id`, el backend la vincula al cliente.
   * Devuelve la dirección creada (incluye `id`).
   */
  createCustomerAddress(
    payload: CreateAddressPayload,
  ): Observable<{ id: number } & Record<string, unknown>> {
    const url = `${this.apiUrl}/store/addresses`;
    return this.http.post<any>(url, payload).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error creating customer address:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  /**
   * PATCH /store/orders/:id
   * Asigna una dirección de envío existente a la orden. La respuesta incluye
   * la relación `addresses_orders_shipping_address_idToaddresses` poblada.
   */
  updateOrderShippingAddress(
    orderId: string,
    shippingAddressId: number,
  ): Observable<Order> {
    const url = `${this.apiUrl}/store/orders/${orderId}`;
    return this.http
      .patch<any>(url, { shipping_address_id: shippingAddressId })
      .pipe(
        map((r) => r.data || r),
        catchError((error) => {
          console.error('Error updating order shipping address:', error);
          return throwError(() => this.buildApiError(error));
        }),
      );
  }

  /**
   * PATCH /store/addresses/:id
   * Edita una dirección existente (ej. la dirección de envío ya asignada a
   * una orden). El backend (`addresses.controller.update`) requiere permiso
   * `store:addresses:update` y acepta `UpdateAddressDto = PartialType(CreateAddressDto)`.
   * Devuelve la dirección actualizada.
   */
  updateAddress(
    addressId: number,
    payload: UpdateAddressPayload,
  ): Observable<{ id: number } & Record<string, unknown>> {
    const url = `${this.apiUrl}/store/addresses/${addressId}`;
    return this.http.patch<any>(url, payload).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error updating address:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }

  /**
   * B5 — `POST /store/orders/:id/shipping-tax/repair`.
   *
   * Repara la copia del impuesto del envío (`orders.shipping_tax_*`):
   * `complete_rate` la completa desde su tarifa conservando el monto
   * cobrado; `clear` la vacía (el backend responde 409 si el impuesto ya
   * está contabilizado). Nunca toca `shipping_cost` ni `grand_total`.
   */
  repairShippingTax(
    orderId: number,
    action: RepairShippingTaxAction,
    reason: string,
  ): Observable<RepairShippingTaxResult> {
    const url = `${this.apiUrl}/store/orders/${orderId}/shipping-tax/repair`;
    return this.http.post<any>(url, { action, reason }).pipe(
      map((r) => r.data || r),
      catchError((error) => {
        console.error('Error repairing shipping tax:', error);
        return throwError(() => this.buildApiError(error));
      }),
    );
  }
}
