import { Injectable } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Observable, of, throwError, Subject } from 'rxjs';
import { catchError, map, switchMap, tap, timeout, delay } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import { StoreContextService } from '../../../../../core/services/store-context.service';
import {
  parseApiError,
  type InsufficientStockItem,
} from '../../../../../core/utils/parse-api-error';
import { PaymentMethodsCatalogService } from '../../../../../shared/services/payment-methods-catalog.service';
import { PosCashRegisterService } from './pos-cash-register.service';
import {
  CartItem,
  CartState,
  fulfillmentModeForLine,
  isServiceReservationSale,
  posLineOptionIds,
} from '../models/cart.model';
import {
  findUnscheduledStationLine,
  findUnsavedScheduleOnLinkedOrder,
  stationBookingWithOptionsBlocker,
  newBookingBlock,
} from './pos-station-booking.service';
import {
  resolveLineUnits,
  resolveSaleUnitSnapshot,
  scannedBarcodeOf,
  resolveStockUnitsConsumed,
} from '../utils/line-units.util';
import { returnedMoneyBlocker } from '../utils/returned-money.util';
import { savedSaleTotals, unsavedTotalDiffers } from '../utils/saved-sale-totals.util';
import {
  PaymentMethod,
  PaymentRequest,
  PaymentResponse,
  Transaction,
} from '../models/payment.model';
import {
  PosShippingAddress,
  PosShippingSaleData,
  posShippingRateIdForPayload,
} from '../models/shipping.model';
import { PosApiService, ServerSaleTotals } from './pos-api.service';
import { PosScheduledOrderService } from './pos-scheduled-order.service';
import { PosSellerCodeService } from './pos-seller-code.service';
import { PosSaleReplacementService, REPLACED_SALE_UNREAD_MESSAGE } from './pos-sale-replacement.service';
import type { TableStatus } from '../../restaurant-ops/tables/interfaces';
// B15(2) — cobro multimétodo sobre una orden adoptada: reusa el mismo
// `flow/pay` que ya usa `pos-payment-step.component.ts` para el borrador
// reabierto (`editingOrderId`). Servicio compartido, solo se CONSUME aquí
// (no se edita `order-flow.service.ts` ni el controlador backend).
import { StoreOrdersService } from '../../orders/services/store-orders.service';
import type { Order } from '../../orders/interfaces/order.interface';

export interface PosSalePaymentResponse {
  /** flow/pay reuses the checkout step but has no success flag. */
  success?: boolean;
  order?: any;
  payment?: any;
  /**
   * Cobro multimétodo: un elemento por tramo, con la MISMA forma que
   * `payment`. Solo presente cuando el cobro usó `payments[]`; el escalar
   * no la trae y `payment` sigue siendo el primero.
   */
  payments?: PosPaymentLegResult[];
  /**
   * QUI-576 — retención sufrida que el cliente agente retenedor practicó
   * sobre el cobro POS de contado. `payment.amount` (o la Σ de `payments`)
   * es lo cobrado (neto); `total` explica la diferencia contra el total de
   * la orden. Ausente sin retención.
   */
  withholding?: PosSaleWithholding;
  message?: string;
  change?: number;
  nextAction?: { type: 'redirect' | '3ds' | 'await' | 'none'; url?: string; data?: any };
  previous_table_status?: TableStatus;
  /** QUI-1488 — la venta queda pendiente hasta verificar la transferencia. */
  awaiting_transfer?: boolean;
}

/** QUI-576 — Línea de retención sufrida tal como la devuelve el backend. */
export interface PosSaleWithholdingLine {
  withholding_type: 'retefuente' | 'reteiva' | 'reteica';
  concept_code: string;
  concept_id?: number;
  rate: number;
  base: number;
  amount: number;
  role: 'practiced' | 'suffered' | 'self';
  account_role: string;
  account_code?: string | null;
}

/** QUI-576 — `PosPaymentResponseDto.withholding`. */
export interface PosSaleWithholding {
  total: number;
  lines: PosSaleWithholdingLine[];
}

/**
 * Tramo de un cobro multimétodo de contado (`PaymentLegDto` del backend).
 * Claves snake_case EXACTAS: `forbidNonWhitelisted` rechaza cualquier otra.
 */
export interface PosPaymentLeg {
  store_payment_method_id: number;
  amount: number;
  amount_received?: number;
  payment_reference?: string;
  bank_account_id?: number;
}

/** Tramo tal como lo devuelve `POST /store/payments/pos` (forma de `payment`). */
export interface PosPaymentLegResult {
  id: number;
  amount: number;
  payment_method: string;
  status: string;
  transaction_id?: string;
  change?: number;
}

// Re-export types for component usage
export type {
  PaymentMethod,
  PaymentRequest,
  PaymentResponse,
  Transaction,
} from '../models/payment.model';

/**
 * B7 — la nota de envío viajaba SOLO en `internal_notes`, columna que
 * `order-flow.service.ts` reescribe como metadata JSON (`_flow_metadata`) en
 * la primera transición de estado; los proveedores de impresión (p.ej.
 * `dispatch-ticket.provider.ts`) leen `order.notes`, una columna DISTINTA que
 * el backend ya acepta (`CreatePosPaymentDto.notes`) pero que el POS nunca
 * poblaba. Se arma aquí, en un solo lugar, para venta con envío y borrador:
 * la nota de entrega (etiquetada, para no confundirla con la nota general
 * del carrito) + la nota del carrito si también existe. `internal_notes` NO
 * se toca — sigue recibiendo lo mismo que hoy.
 */
function buildShippingNotes(
  cartNotes: string | null | undefined,
  deliveryNotes: string | null | undefined,
): string {
  const parts: string[] = [];
  const cart = (cartNotes || '').trim();
  const delivery = (deliveryNotes || '').trim();
  if (cart) parts.push(cart);
  if (delivery) parts.push(`Nota de envío: ${delivery}`);
  return parts.join(' | ');
}

/**
 * CP-POS-CREAR-EDITAR-COBRAR-001 / B.3 + vendix-error-handling:
 * rethrow normalized HTTP errors instead of swallowing them into
 * `of({ success: false, message })`. The previous shape buried a real 4xx
 * behind a synthetic `success: false` payload so the cashier saw "Error al
 * procesar el pago" for everything from `POS_CUSTOMER_REQUIRED_001` to
 * `POS_STOCK_INSUFFICIENT_001` and couldn't branch on `error_code`.
 *
 * This helper runs `parseApiError` (which already maps `error_code` →
 * `ERROR_MESSAGES[code]`, falls back to `details.blockers[0].problem` or the
 * backend `message`, and otherwise uses `DEFAULT_ERROR_MESSAGE`) and rethrows
 * an `Error` with `errorCode` and `details` attached as own properties so the
 * caller can do `if (err.errorCode === 'POS_CUSTOMER_REQUIRED_001') ...`.
 *
 * No-overselling guard (`INV_STOCK_INSUFFICIENT_LINES` / `INV_STOCK_002`):
 * also attaches `stockShortages` — the same normalized list `parseApiError`
 * already computes — so a caller can render the itemized product/insumo
 * list instead of just the flat `userMessage` string, without re-parsing
 * `details` itself.
 */
function rethrowApiError<T = never>(error: unknown): Observable<T> {
  const parsed = parseApiError(error);
  const wrapped = new Error(parsed.userMessage) as Error & {
    errorCode: string | null;
    details: unknown;
    devMessage: string | null;
    stockShortages?: InsufficientStockItem[];
  };
  wrapped.errorCode = parsed.errorCode;
  wrapped.details = parsed.details;
  wrapped.devMessage = parsed.devMessage;
  if (parsed.stockShortages?.length) {
    wrapped.stockShortages = parsed.stockShortages;
  }
  // Preserve the original HttpErrorResponse so consumers that need the
  // raw status (network errors, retry policies) still have it.
  (wrapped as any).cause = error;
  return throwError(() => wrapped);
}

/**
 * Contrato congelado con el backend (plan pos-draft-without-cash-session,
 * paso 4): HTTP 409 cuando un cobro exige caja abierta y el usuario no
 * tiene sesión (`require_session_for_sales` activo). Mensaje UX:
 * "Abre tu caja para registrar pagos."
 */
const CASH_SESSION_REQUIRED_CODE = 'CASH_SESSION_REQUIRED_001';

/** 409: una venta nueva no vale en el servidor lo que mostraba la pantalla. */
const SALE_TOTAL_CHANGED_CODE = 'POS_SALE_TOTAL_CHANGED_001';

@Injectable({
  providedIn: 'root',
})
export class PosPaymentService {
  private readonly apiUrl = `${environment.apiUrl}/store/payments/pos`;

  /**
   * Emitted when a transactional action requires an active cash register session.
   * The POS component listens to this to show the session-open modal.
   */
  private readonly _sessionRequired = new Subject<void>();
  readonly sessionRequired$ = this._sessionRequired.asObservable();

  /**
   * QUI-1435 — la orden guardada no vale lo que muestra la pantalla, aunque nadie
   * la haya marcado «sin guardar». La caja la vuelve a poner al día.
   */
  private readonly _savedTotalDiffers = new Subject<Order>();
  readonly savedTotalDiffers$ = this._savedTotalDiffers.asObservable();

  /**
   * QUI-1435 — el servidor no registró la venta porque para él vale otra cosa.
   * La caja muestra estos montos; una orden guardada se actualiza antes de cobrarla.
   */
  private readonly _saleTotalChanged = new Subject<ServerSaleTotals>();
  readonly saleTotalChanged$ = this._saleTotalChanged.asObservable();

  /** Whether require_session_for_sales is active (set from store settings) */
  private _requireSessionForSales = false;

  setRequireSessionForSales(value: boolean): void {
    this._requireSessionForSales = value;
  }

  /**
   * Validates cash register session for transactional operations.
   * Returns an error Observable if session is required but missing.
   * Returns null if validation passes.
   */
  private validateCashRegisterSession(): Observable<never> | null {
    if (!this.cashRegisterService.isEnabled) return null;
    if (!this._requireSessionForSales) return null;
    if (this.cashRegisterService.hasActiveSession()) return null;

    // Emit event so POS component can show the open-session modal
    this._sessionRequired.next();
    return throwError(
      () => new Error('Debes abrir una caja registradora para procesar ventas.'),
    );
  }

  /**
   * Paso 4 del plan: cuando el backend rechaza un cobro con
   * `CASH_SESSION_REQUIRED_001`, se reutiliza la UX de la validación local
   * (emitir `_sessionRequired` para que `pos.component.ts` abra el modal de
   * apertura de caja) y se relanza el error normalizado para que el
   * llamador siga ramificando por `errorCode`.
   */
  private rethrowChargeError(error: unknown): Observable<never> {
    this.emitSessionRequiredIfCashGate(error);
    return rethrowApiError(error);
  }

  /**
   * Emite `_sessionRequired` solo ante el gate de caja del backend.
   * Tolera el `HttpErrorResponse` crudo (llamadas `http.post` directas) y
   * el wrapper `buildApiError` (`StoreOrdersService.flowPayOrder`, que trae
   * `errorCode` en camelCase y el crudo en `cause`): pasarle el wrapper tal
   * cual a `parseApiError` siempre daría `errorCode: null`.
   */
  private emitSessionRequiredIfCashGate(error: unknown): void {
    const wrapped = error as { errorCode?: unknown; cause?: unknown } | null;
    const directCode =
      typeof wrapped?.errorCode === 'string' ? wrapped.errorCode : null;
    const code =
      directCode ?? parseApiError(wrapped?.cause ?? error).errorCode;
    if (code === CASH_SESSION_REQUIRED_CODE) {
      this._sessionRequired.next();
    }
  }

  private transactions: Transaction[] = [];

  /**
   * QUI-1435 — única puerta para cobrar una orden guardada desde la caja: con
   * cambios sin guardar, o con un total guardado distinto al de la pantalla, no
   * se cobra; primero se actualiza. El servidor cobra lo que tiene guardado, no
   * lo que se ve. Una venta nueva (`orderId` vacío) pasa directo.
   */
  whenOrderSaved<T>(
    cartState: CartState,
    orderId: number | null | undefined,
    charge: (order?: Order) => Observable<T>,
  ): Observable<T> {
    if (orderId == null) return charge();
    if (cartState.hasUnsavedChanges) {
      return throwError(() => new Error(
        'La orden tiene cambios sin guardar. Toca «Actualizar» antes de cobrarla; si no lo ves, cierra el cobro y toca «Cobrar» de nuevo.',
      ));
    }
    return this.ordersService.getOrderById(String(orderId)).pipe(switchMap((order) => {
      if (!unsavedTotalDiffers(cartState, order)) return charge(order);
      const blocker = returnedMoneyBlocker(order);
      if (blocker) return throwError(() => new Error(blocker));
      this._savedTotalDiffers.next(order);
      return throwError(() => new Error(
        'No se cobró: el total de la pantalla no es el de la orden guardada. Revisa el total y actualízala si te lo pide.',
      ));
    }));
  }

  /**
   * Pedido programado: agrega `schedule` solo cuando el cajero lo eligió y el
   * ajuste está activo en la tienda actual. Una reserva de servicio (venta sin
   * nada que entregar) nunca es un pedido programado: no lo lleva aunque haya
   * quedado una franja elegida. Sin elección el payload queda idéntico al de hoy.
   */
  private withSchedule<T extends object>(body: T, cartState: CartState): T {
    const scheduled = this.scheduledOrders;
    const schedule = scheduled?.schedule() ?? null;
    if (!schedule || !scheduled?.enabled() || isServiceReservationSale(cartState)) {
      return body;
    }
    return { ...body, schedule };
  }

  /**
   * Registra una venta en firme. QUI-1341 — si reemplaza una venta a crédito sin
   * productos lleva cuál, y al guardarse informa qué pasó con ella. Si aún no se
   * pudo leer cuál es, no se registra.
   */
  private postSale(body: object, cartState: CartState): Observable<any> {
    if (this.saleReplacement?.isUnread(cartState)) {
      return throwError(() => new Error(REPLACED_SALE_UNREAD_MESSAGE));
    }
    // Con `order_id` cobra o fía una orden que ya existe.
    const { order_id } = body as { order_id?: number | null };
    // Siempre dice cuánto valen los productos en la pantalla: si el servidor va a
    // registrar otro total, no registra nada. `whenOrderSaved` no lo reemplaza:
    // mira lo guardado, y este cobro se vuelve a calcular con las promociones de hoy.
    const shown = Number(Number(cartState.summary.total).toFixed(2));
    return this.whenOrderSaved(cartState, order_id, () => this.http
      .post<any>(this.apiUrl, {
        ...body,
        expected_total: shown,
        ...this.saleReplacement?.payload(cartState),
      })
      .pipe(
        catchError((error) => {
          const { errorCode, details } = parseApiError(error);
          if (errorCode === SALE_TOTAL_CHANGED_CODE && details?.sale) {
            this._saleTotalChanged.next({ ...details.sale, ...(order_id != null ? { order_id } : {}) });
          }
          return throwError(() => error);
        }),
        tap((response) => {
          const data = response?.data || response;
          if (data?.success) this.saleReplacement?.finish(data.replaced_order);
        }),
      ));
  }

  constructor(
    private http: HttpClient,
    private storeContextService: StoreContextService,
    private cashRegisterService: PosCashRegisterService,
    private paymentMethodsCatalog: PaymentMethodsCatalogService,
    private posApi: PosApiService,
    private ordersService: StoreOrdersService,
    // Opcional: los specs construyen el servicio a mano sin este colaborador.
    private scheduledOrders?: PosScheduledOrderService,
    private sellerCode?: PosSellerCodeService,
    private saleReplacement?: PosSaleReplacementService,
  ) {}

  /**
   * Get register_id from centralized service.
   * Uses PosCashRegisterService which handles both feature-enabled (DB) and
   * feature-disabled (localStorage) modes transparently.
   */
  private getRegisterId(): string | null {
    return this.cashRegisterService.getRegisterId();
  }

  private mapCartItemsForPos(
    cartState: CartState,
    forceTakeaway = false,
    hasOrderId: boolean = cartState.linkedOrderId != null,
  ): any[] {
    // QUI-1089 — a sale that creates its order carries the schedule of each
    // service line (`booking`): the backend creates the reservations in the
    // same transaction. An order already in progress (the sale sends
    // `order_id`) gets them through `PUT /items` instead, so it sends none.
    const carriesBookings = !hasOrderId;
    return cartState.items.map((item) => {
      const mapped = this.mapCartItemForPos(item, forceTakeaway);
      const booking = carriesBookings ? newBookingBlock(item) : undefined;
      return booking ? { ...mapped, booking } : mapped;
    });
  }

  /** Saved booking ids of the cart; schedules not created yet (id 0) are excluded. */
  private savedBookingIds(cartState: CartState): number[] {
    return (cartState.pendingBookings ?? [])
      .map((b) => Number(b.id))
      .filter((id) => Number.isFinite(id) && id > 0);
  }

  private getAppliedPromotionIds(cartState: CartState): number[] {
    return cartState.appliedDiscounts
      .filter((discount) => discount.promotion_id && !discount.coupon_id)
      .map((discount) => Number(discount.promotion_id))
      .filter((promotionId) => Number.isFinite(promotionId));
  }

  private mapCartItemForPos(item: CartItem, forceTakeaway = false): any {
    // CP-POS-SVC-PERF-001 / Bugfix — `item.product.id` can be a number
    // (DB ids) or a string (synthetic ids for custom lines like
    // `custom-<uuid>`). Calling `.startsWith` on a number throws
    // `startsWith is not a function` and breaks Guardar / Cobrar.
    // Coerce to string before the prefix check.
    const productId = item.product.id;
    const productIdStr =
      productId == null ? '' : String(productId);
    const isCustomItem =
      item.itemType === 'custom' || productIdStr.startsWith('custom-');
    // QUI-648 — un solo multiplicador para peso legado, presentación y precio
    // por N unidades. Con escala 1 devuelve la cantidad, como siempre.
    const lineUnits = resolveLineUnits(item);
    const taxRate = item.taxRate ?? this.calculateItemTaxRate(item);
    const categoryIds = this.getProductCategoryIds(item);

    let notes = item.notes || '';
    if (item.booking && (item.booking.date || item.booking.start_time)) {
      const bookingData = {
        booking_id: item.booking.booking_id ?? null,
        product_id: item.product.id,
        product_variant_id: item.variant_id ?? null,
        provider_id: item.booking.provider_id ?? null,
        provider_name: item.booking.provider_name ?? null,
        station_id: item.booking.station_id ?? null,
        station_name: item.booking.station_name ?? null,
        date: item.booking.date,
        start_time: item.booking.start_time,
        end_time: item.booking.end_time,
        service_location_type: item.booking.service_location_type ?? 'shop',
        notes: item.booking.notes ?? '',
        ...(item.booking.pax_adults != null
          ? { pax_adults: item.booking.pax_adults, pax_children: item.booking.pax_children ?? 0 }
          : {}),
        ...(item.booking.departure_id ? { departure_id: item.booking.departure_id } : {}),
      };
      const marker = `[BOOKING:${JSON.stringify(bookingData)}]`;
      if (!notes.includes('[BOOKING:')) {
        notes = notes ? `${notes} ${marker}` : marker;
      }
    }

    return {
      item_type: isCustomItem ? 'custom' : 'product',
      product_id: isCustomItem ? null : parseInt(productIdStr, 10),
      category_id: isCustomItem ? undefined : categoryIds[0],
      category_ids: isCustomItem ? undefined : categoryIds,
      product_name: item.product.name,
      description: item.description || item.product.description || undefined,
      notes: notes || undefined,
      product_sku: isCustomItem ? undefined : item.product.sku,
      quantity: item.quantity,
      // Adiciones: el delta del cajero es solo visual; el servidor recalcula
      // el precio desde `option_ids`, así que `unit_price` viaja SIN delta.
      unit_price: Number((item.unitPrice - (item.option_delta ?? 0)).toFixed(2)),
      // QUI-1277 — siempre viaja (vacío si no se eligió): la caja tiene
      // selector, así que el servidor le exige los grupos obligatorios.
      ...(!isCustomItem
        ? {
            option_ids: posLineOptionIds(item),
            // Solo si hay notas: el cobro sin notas viaja idéntico a hoy.
            ...(item.option_notes?.length ? { option_notes: item.option_notes } : {}),
          }
        : {}),
      // F-218 — `final_unit_price` es el único portador del bruto declarado y
      // declararlo arma el guard `store:pos:price_override` en el backend. Viaja
      // SOLO con edición real del cajero (`isPriceOverridden`) o ítem custom
      // (precio digitado, sin catálogo contra el cual caer). En la línea normal
      // se omite (no `null`): el backend cae a `catalogFinalPrice`.
      ...((item.isPriceOverridden === true || isCustomItem) && {
        final_unit_price: Number(item.finalPrice.toFixed(2)),
      }),
      total_price: Number((item.finalPrice * lineUnits).toFixed(2)),
      tax_rate: taxRate,
      tax_amount_item:
        item.taxAmount > 0 && lineUnits > 0
          ? Number((item.taxAmount / lineUnits).toFixed(2))
          : undefined,
      tax_category_id: item.taxCategoryId || undefined,
      cost:
        !isCustomItem && item.product.cost
          ? parseFloat(item.product.cost.toString())
          : undefined,
      product_variant_id: isCustomItem ? null : item.variant_id || null,
      variant_sku: isCustomItem ? null : item.variant_sku || null,
      variant_attributes: isCustomItem ? null : item.variant_attributes || null,
      applied_price_tier_id: isCustomItem
        ? null
        : item.applied_price_tier_id || null,
      ...(isCustomItem ? {} : scannedBarcodeOf(item)),
      // Unidades de stock reales de la línea: pesada convertida a la unidad
      // de stock, o paquetes × empaque. La unidad de venta ya viene en unidad
      // mínima y NO se vuelve a multiplicar (ver `resolveStockUnitsConsumed`).
      stock_units_consumed: isCustomItem ? null : resolveStockUnitsConsumed(item),
      weight: item.weight || undefined,
      weight_unit: item.weight_unit || undefined,
      ...(isCustomItem ? {} : resolveSaleUnitSnapshot(item)),
      price_override_reason: item.isPriceOverridden
        ? item.priceOverrideReason
        : undefined,
      // E.1: exact cashier-confirmed units reach the transactional stock/serial seam.
      ...(!isCustomItem && item.serial_ids?.length ? { serial_ids: item.serial_ids } : {}),
      ...(!isCustomItem && item.serial_numbers?.length ? { serial_numbers: item.serial_numbers } : {}),
      // Plan KDS fire-flows (F1): forward the cashier's "usar stock" intent
      // from the cart so the backend can persist it on order_items and
      // route the line through the payment-side inventory decrement
      // instead of the kitchen fire. Only meaningful for `prepared`
      // products; ignored for everything else.
      skip_kds: item.skipKds === true,
      // QUI-999 — the cashier's "Del stock / A producción" choice, only for
      // lines where the matrix lets the cashier choose (producible with
      // stock). Never sent for any other line: the server applies the matrix.
      ...(!isCustomItem &&
        fulfillmentModeForLine(item) === 'choose' && {
          fulfillment_destination: item.fulfillmentChoice ?? 'stock',
        }),
      // QUI-653 — "Para llevar" a nivel de orden (paso Consumo en 'entrega',
      // ver `isTakeawayOrder` del checkout-shell, que llega como
      // `forceTakeaway`) o marca per-línea del carrito. Solo se envía cuando
      // aplica: el backend ya tiene default false.
      ...((item.isTakeaway === true || forceTakeaway === true) && {
        is_takeaway: true,
      }),
    };
  }

  private getProductCategoryIds(item: CartItem): number[] {
    const product = item.product as any;
    const rawCategoryIds = Array.isArray(product.category_ids)
      ? product.category_ids
      : product.category_id
        ? [product.category_id]
        : [];

    return rawCategoryIds
      .map((categoryId: string | number) => Number(categoryId))
      .filter((categoryId: number) => Number.isFinite(categoryId));
  }

  private calculateItemTaxRate(item: CartItem): number | undefined {
    const product = item.product;
    if (!product?.tax_assignments?.length) return undefined;
    const rateSum = product.tax_assignments.reduce(
      (sum: number, assignment: any) => {
        const assignmentRate =
          assignment.tax_categories?.tax_rates?.reduce(
            (rateTotal: number, rate: any) =>
              rateTotal + parseFloat(rate.rate || '0'),
            0,
          ) || 0;
        return sum + assignmentRate;
      },
      0,
    );
    return rateSum || undefined;
  }

  /**
   * Payment methods available for POS charging.
   *
   * Delegates to the shared {@link PaymentMethodsCatalogService}, which hits the
   * same context-aware endpoint (`GET /store/payments/payment-methods`) and maps
   * the response to the canonical `PaymentMethod` shape. Kept as a thin wrapper
   * so existing POS/table consumers keep their `getPaymentMethods()` call site.
   */
  getPaymentMethods(): Observable<PaymentMethod[]> {
    return this.paymentMethodsCatalog.getEnabledMethods();
  }

  /**
   * Process payment for immediate sale
   */
  processPayment(request: PaymentRequest): Observable<PaymentResponse> {
    const sessionError = this.validateCashRegisterSession();
    if (sessionError) return sessionError;

    const user_id = this.storeContextService.getUserId();
    if (!user_id) {
      return throwError(
        () => new Error('Usuario no identificado. Inicie sesión nuevamente.'),
      );
    }

    const register_id = this.getRegisterId();

    // For payment-only, we might not always have a customer if it's a direct charge (e.g. paying a debt).
    // But the request has customerEmail. If we don't have a structured customer, we fail?
    // The previous code used request.customerEmail.

    const payment_data = {
      customer_id: request.customerId, // Consumer must provide this
      customer_email: request.customerEmail,
      store_id: this.getStoreId(),
      items: [],
      subtotal: Number(parseFloat(request.amount.toString()).toFixed(2)),
      tax_amount: 0,
      discount_amount: 0,
      total_amount: Number(parseFloat(request.amount.toString()).toFixed(2)),
      requires_payment: true,
      store_payment_method_id: parseInt(request.paymentMethod.id),
      amount_received: Number(
        parseFloat((request.cashReceived || request.amount).toString()).toFixed(
          2,
        ),
      ),
      payment_reference: request.reference || '',
      // QUI-728 (E.1) — la cuenta de destino elegida en el collector viaja con
      // el pago. Se omite la clave cuando no hay cuenta (transferencia legacy
      // sin FK, o método distinto de bank_transfer): `undefined` explícito
      // dispararía el `forbidNonWhitelisted` en ningún caso, pero omitirla
      // deja el payload idéntico al de hoy para el resto de métodos.
      ...(request.bank_account_id != null
        ? { bank_account_id: request.bank_account_id }
        : {}),
      wompi_payment_method: (request.paymentMethod?.original as any)?.system_payment_method?.type === 'wompi'
        ? request.metadata?.wompiPaymentMethod
        : undefined,
      wallet_id: request.metadata?.walletId,
      return_url: window.location.origin + '/pos/payment-callback',
      register_id: register_id,
      seller_user_id: user_id,
      ...this.sellerCode?.payload(),
      internal_notes: '',
      update_inventory: false,
    };

    return this.http.post<any>(this.apiUrl, payment_data).pipe(
      map((response) => {
        const data = response.data || response;
        if (data.success) {
          return {
            success: true,
            transactionId:
              data.payment?.transaction_id ||
              data.payment?.id ||
              this.generateTransactionId(),
            message: data.message || 'Pago procesado correctamente',
            change: data.payment?.change,
            nextAction: data.payment?.nextAction || data.nextAction,
          };
        } else {
          return {
            success: false,
            message: data.message || 'Error al procesar el pago',
          };
        }
      }),
      catchError((error) => this.rethrowChargeError(error)),
    );
  }

  /**
   * Process sale with payment (cash sale)
   *
   * QUI-649 — bifurcación por modo:
   *   - Si el carrito está ADOPTADO (`linkedOrderId` presente), el POS cobra
   *     sobre la orden ya creada por el backend. Vamos a
   *     `POST /store/payments` (endpoint "Process payment for existing
   *     order") en vez de `POST /store/payments/pos` (que crea una orden
   *     nueva además de cobrar). Esto cierra el invariante "una sola orden
   *     por sesión de POS con reserva".
   *   - Si el carrito es local, mantenemos el flujo legacy contra
   *     `/store/payments/pos`.
   */
  processSaleWithPayment(
    cartState: CartState,
    paymentRequest: PaymentRequest,
    createdBy: string,
    tableSessionId?: number | null,
    tableId?: number | null,
    // QUI-653 — decisión "Para llevar" de la orden (el shell la computa como
    // `isTakeawayOrder`). Se estampa en las líneas sin mutar el carrito.
    takeawayOrder?: boolean | null,
    /** Route a serialized adopted draft through the POS order transaction, not flow/pay. */
    usePosOrderTransaction = false,
    // QUI-653 (PR #840): delivery decision stamped on lines without mutating cart.
    deliveryType?: string | null,
  ): Observable<PosSalePaymentResponse> {
    const sessionError = this.validateCashRegisterSession();
    if (sessionError) return sessionError;

    const user_id = this.storeContextService.getUserId();
    if (!user_id) {
      return throwError(() => new Error('Usuario no identificado.'));
    }

    const register_id = this.getRegisterId();

    // QUI-970: station lines must be scheduled with a persisted booking
    // before charging — the payments gate rejects them otherwise.
    const unscheduledStation = findUnscheduledStationLine(cartState);
    if (unscheduledStation) return throwError(() => new Error(unscheduledStation));
    const unsavedSchedule = findUnsavedScheduleOnLinkedOrder(cartState);
    if (unsavedSchedule) return throwError(() => new Error(unsavedSchedule));

    // QUI-649 — bifurcar al processor de orden adoptada: carga el
    // `linkedOrderId` directamente, con table session + restaurant table
    // propagados al backend para que el cierre de mesa refleje el cobro.
    if (cartState.linkedOrderId != null && !usePosOrderTransaction) {
      return this.chargeAdoptedOrder(
        cartState,
        paymentRequest,
        String(user_id),
        register_id,
        tableSessionId,
        tableId,
      );
    }

    // Check if anonymous sale is allowed
    const isAnonymousSale = paymentRequest.isAnonymousSale === true;
    // QUI-737 (B.4) — el alias es otra vía legítima de "sin cliente formal".
    const customerAlias = (paymentRequest as any).customer_alias;

    // For non-anonymous sales, customer is required (salvo alias).
    if (!isAnonymousSale && !customerAlias && !cartState.customer) {
      return throwError(
        () => new Error('Debe seleccionar un cliente para procesar la venta.'),
      );
    }

    // Build sale data with conditional customer fields.
    //
    // IMPORTANT — Promotions and coupons:
    //   The backend is the source of truth for `discount_amount` and the
    //   final `grand_total`. We send `promotion_ids` (manual promotions
    //   selected by the cashier) and `coupon_code`; the backend recalculates
    //   the actual discount via `PromotionEngineService.quoteDiscounts` and
    //   `CouponsService.validate`. Any locally computed `discount_amount` is
    //   intentionally omitted so the frontend cannot override the server
    //   calculation.
    //
    // Cobro multimétodo de contado: con 2+ tramos se envía `payments[]` tal
    // cual y se OMITEN las claves escalares de método (el backend prefiere
    // `payments[]` y el escalar de `CreatePosPaymentDto` es opcional).
    const multiPayments = (
      paymentRequest as { payments?: PosPaymentLeg[] }
    ).payments;
    // Abono (`is_partial_payment`): contado below the total. `payments[]` then
    // carries the legs that add up to what is collected now, even with one leg.
    const isPartialPayment =
      (paymentRequest as { is_partial_payment?: boolean }).is_partial_payment === true &&
      Array.isArray(multiPayments) &&
      multiPayments.length >= 1;
    const hasMultiPayments =
      Array.isArray(multiPayments) && (multiPayments.length >= 2 || isPartialPayment);
    const sale_data: any = {
      store_id: this.getStoreId(),
      ...(usePosOrderTransaction && cartState.linkedOrderId != null
        ? { order_id: cartState.linkedOrderId }
        : {}),
      ...(tableSessionId == null && tableId == null
        ? { delivery_type: 'direct_delivery' }
        : {}),
      // QUI-653 — 'Para llevar' de la orden estampado por línea.
      items: this.mapCartItemsForPos(cartState, takeawayOrder === true),
      subtotal: Number(
        parseFloat(cartState.summary.subtotal.toString()).toFixed(2),
      ),
      tax_amount: Number(
        parseFloat(cartState.summary.taxAmount.toString()).toFixed(2),
      ),
      promotion_ids: this.getAppliedPromotionIds(cartState),
      total_amount: Number(
        parseFloat(cartState.summary.total.toString()).toFixed(2),
      ),
      ...(paymentRequest.tip_amount != null && paymentRequest.tip_amount > 0
        ? {
            tip_amount: paymentRequest.tip_amount,
            tip_type: paymentRequest.tip_type,
            tip_value: paymentRequest.tip_value,
            tip_waiter_id: paymentRequest.tip_waiter_id,
          }
        : {}),
      requires_payment: true,
      payment_form: '1', // DIAN: contado
      // QUI-576 (P1-4) — el POS web cobra el NETO a un cliente agente
      // retenedor (total − retención) en el cobro directo de contado, igual
      // que su preview (`resolvePosChargeRoute` → `pos_payments`). Sin la
      // bandera el backend cobra el bruto (contrato del POS móvil).
      collect_net_of_withholding: true,
      // QUI-1160: a $0 sale with nothing of value sends no method at all.
      ...(hasMultiPayments
        ? {
            payments: multiPayments,
            ...(isPartialPayment ? { is_partial_payment: true } : {}),
          }
        : paymentRequest.noCharge === true
        ? {}
        : {
            store_payment_method_id: parseInt(paymentRequest.paymentMethod.id),
            // QUI-576 (P2-2) — sólo el efectivo informa lo recibido. Sin
            // `cashReceived` (tarjeta, transferencia…) se omite y el backend
            // usa el total a cobrar (el NETO si hay retención), en vez del
            // bruto que mandaba este fallback.
            ...(paymentRequest.cashReceived
              ? {
                  amount_received: Number(
                    parseFloat(paymentRequest.cashReceived.toString()).toFixed(2),
                  ),
                }
              : {}),
            payment_reference: paymentRequest.reference || '',
            // QUI-728 (E.1) — el selector de cuentas del collector emite
            // `bankAccountId`; `pos-payment-step` lo pasa como `bank_account_id` y
            // aquí viaja al backend, que lo valida y lo persiste en
            // `payments.bank_account_id` (`processPosPaymentTransaction`). Omitir la
            // clave cuando no hay cuenta: un `bank_account_id` ausente deja el pago
            // en "Pagos sin asignar" (E.2), que es la degradación deliberada.
            ...(paymentRequest.bank_account_id != null
              ? { bank_account_id: paymentRequest.bank_account_id }
              : {}),
          }),
      ...(hasMultiPayments && paymentRequest.idempotencyKey
        ? { idempotency_key: paymentRequest.idempotencyKey }
        : {}),
      wompi_payment_method: (paymentRequest.paymentMethod?.original as any)?.system_payment_method?.type === 'wompi'
        ? paymentRequest.metadata?.wompiPaymentMethod
        : undefined,
      wallet_id: paymentRequest.metadata?.walletId,
      return_url: window.location.origin + '/pos/payment-callback',
      register_id: register_id,
      seller_user_id: user_id,
      ...this.sellerCode?.payload(),
      internal_notes: cartState.notes || '',
      update_inventory: true,
      ...this.codePayload(cartState, usePosOrderTransaction ? cartState.linkedOrderId : null),
      booking_ids: this.savedBookingIds(cartState),
      // Bug 1 / Obj 4 (Fase K): when the cashier opened/selected a
      // table from the inline picker in `pos-payment-interface`, the
      // backend closes out the table's existing draft order instead
      // of creating a brand-new one. The backend re-derives totals
      // from the items already on the order.
      ...(tableSessionId != null ? { table_session_id: tableSessionId } : {}),
      // QUI-535: cuando el operador eligió la mesa en el POS y todavía no hay
      // sesión abierta, el cobro viaja con `table_id` y el backend abre (o reusa),
      // cobra y cierra la sesión de esa mesa dentro de la misma transacción. Es el
      // único momento en que el POS ocupa una mesa. Mutuamente excluyente con
      // `table_session_id`, que sigue siendo el camino del módulo de mesas y del QR.
      ...(tableId != null && tableSessionId == null ? { table_id: tableId } : {}),
      ...(deliveryType
        ? { delivery_type: deliveryType }
        : tableId != null || tableSessionId != null
          ? { delivery_type: 'dine_in' }
          : {}),
    };

    // For anonymous sales, use "Consumidor Final" as customer name
    // For regular sales, include customer fields
    // For alias (QUI-737 B.4): customer_id queda null y se manda customer_alias
    // (mutuamente excluyentes — CHECK orders_customer_xor_alias).
    // QUI-743: `customer_name`/`customer_phone` are deprecated server-side
    // (accepted and ignored); the backend identifies the buyer by id/alias.
    if (!isAnonymousSale && cartState.customer) {
      sale_data.customer_id = cartState.customer.id;
      sale_data.customer_email = cartState.customer.email;
    } else if (!isAnonymousSale && customerAlias) {
      sale_data.customer_alias = customerAlias;
    }

    return this.postSale(this.withSchedule(sale_data, cartState), cartState).pipe(
      map((response) => {
        const data = response.data || response;
        if (data.success) {
          // Ensure payment object has correct structure if needed by consumer
          const mappedPayment = data.payment
            ? {
                ...data.payment,
                paymentMethod: paymentRequest.paymentMethod,
                transactionId: data.payment.transaction_id,
              }
            : undefined;

          return {
            success: true,
            ...(data.previous_table_status != null
              ? { previous_table_status: data.previous_table_status as TableStatus }
              : {}),
            order: data.order,
            payment: mappedPayment,
            // Multimétodo: el backend solo trae `payments[]` si el cobro
            // usó tramos; se propaga tal cual para el tiquete local.
            ...(data.payments != null ? { payments: data.payments } : {}),
            // QUI-576 — la retención explica Total vs lo cobrado en el modal.
            ...(data.withholding != null ? { withholding: data.withholding } : {}),
            message: data.message,
            change: data.payment?.change,
            nextAction: data.payment?.nextAction || data.nextAction,
          };
        } else {
          throw new Error(data.message || 'Error al procesar la venta');
        }
      }),
      tap(() => this.scheduledOrders?.reset()),
      catchError((error) => this.rethrowChargeError(error)),
    );
  }

  /**
   * El código puesto en la casilla. Un código de promoción no tiene cupón: viaja
   * solo el código. Al cobrar una orden guardada, `null` le dice al servidor que
   * ya no tiene ninguno; si se omite, conserva la promoción que tenía.
   */
  private codePayload(
    cartState: CartState,
    orderId: number | null | undefined,
  ): { coupon_id?: number; coupon_code?: string | null } {
    return {
      coupon_id: cartState.appliedCoupon?.id || undefined,
      coupon_code: cartState.appliedCoupon?.code ?? (orderId != null ? null : undefined),
    };
  }

  /**
   * Process sale with shipping (home delivery / pickup)
   */
  processShippingSale(
    cartState: CartState,
    shippingData: PosShippingSaleData,
    paymentRequest: PaymentRequest | null,
    createdBy: string,
    creditConfig?: {
      num_installments: number;
      frequency: 'weekly' | 'biweekly' | 'monthly';
      first_installment_date: string;
      interest_rate: number;
      initial_payment: number;
      initial_payment_method_id?: number;
      /** QUI-1159 — cuenta de destino de un abono por transferencia. */
      initial_payment_bank_account_id?: number;
      /** Optional reference of a non-cash initial payment. */
      initial_payment_reference?: string;
    },
    editingOrderId?: number | null,
  ): Observable<any> {
    const sessionError = this.validateCashRegisterSession();
    if (sessionError) return sessionError;

    if (shippingData.manualCostOverride &&
      (shippingData.manualShippingPrice == null ||
        !Number.isFinite(shippingData.manualShippingPrice) || shippingData.manualShippingPrice < 0)) {
      return throwError(() => new Error('Calcula el costo manual de envío antes de cobrar.'));
    }

    const user_id = this.storeContextService.getUserId();
    if (!user_id) {
      return throwError(() => new Error('Usuario no identificado.'));
    }

    const register_id = this.getRegisterId();

    // QUI-970: station lines must be scheduled with a persisted booking
    // before charging — the payments gate rejects them otherwise.
    const unscheduledStation = findUnscheduledStationLine(cartState);
    if (unscheduledStation) return throwError(() => new Error(unscheduledStation));
    const unsavedSchedule = findUnsavedScheduleOnLinkedOrder(cartState);
    if (unsavedSchedule) return throwError(() => new Error(unsavedSchedule));

    const customerAlias = shippingData.customerAlias?.trim() || undefined;
    if (!cartState.customer && !customerAlias) {
      return throwError(
        () => new Error('Indica un cliente o un nombre de referencia para el envío.'),
      );
    }

    const totalWithShipping = Number(
      parseFloat(
        (cartState.summary.total + shippingData.shippingCost).toString(),
      ).toFixed(2),
    );

    // See `processSaleWithPayment` for the rationale on not sending
    // `discount_amount`: the backend recalculates it from `promotion_ids` +
    // `coupon_code` and is the source of truth for the final `grand_total`.
    const sale_data: Record<string, any> = {
      ...(customerAlias
        ? { customer_alias: customerAlias }
        : { customer_id: cartState.customer!.id }),
      customer_email: customerAlias ? undefined : cartState.customer!.email,
      store_id: this.getStoreId(),
      // A reopened draft is already a persisted order. Reuse its id instead
      // of materializing a second row when this shipping checkout charges it.
      ...((editingOrderId ?? cartState.linkedOrderId) != null
        ? { order_id: editingOrderId ?? cartState.linkedOrderId }
        : {}),
      // QUI-653 — el envío (recoger en tienda o domicilio) siempre se empaca
      // para llevar: estampa `is_takeaway` en todas las líneas para que el
      // ticket KDS lo muestre. Esta función solo sirve al flujo de envío.
      items: this.mapCartItemsForPos(
        cartState,
        true,
        (editingOrderId ?? cartState.linkedOrderId) != null,
      ),
      subtotal: Number(
        parseFloat(cartState.summary.subtotal.toString()).toFixed(2),
      ),
      tax_amount: Number(
        parseFloat(cartState.summary.taxAmount.toString()).toFixed(2),
      ),
      promotion_ids: this.getAppliedPromotionIds(cartState),
      total_amount: totalWithShipping,
      ...(paymentRequest?.tip_amount != null && paymentRequest.tip_amount > 0
        ? {
            tip_amount: paymentRequest.tip_amount,
            tip_type: paymentRequest.tip_type,
            tip_value: paymentRequest.tip_value,
            tip_waiter_id: paymentRequest.tip_waiter_id,
          }
        : {}),
      // Shipping fields
      delivery_type: shippingData.deliveryType,
      shipping_method_id: shippingData.shippingMethodId,
      shipping_cost: Number(
        parseFloat(shippingData.shippingCost.toString()).toFixed(2),
      ),
      shipping_address_snapshot: shippingData.shippingAddress,
      ...(!customerAlias && shippingData.shippingAddressId
        ? { shipping_address_id: shippingData.shippingAddressId }
        : {}),
      ...(posShippingRateIdForPayload(shippingData) != null
        ? { shipping_rate_id: posShippingRateIdForPayload(shippingData) }
        : {}),
      ...(paymentRequest?.idempotencyKey
        ? { idempotency_key: paymentRequest.idempotencyKey }
        : {}),
      ...(shippingData.manualCostOverride
        ? { manual_shipping_price: shippingData.manualShippingPrice }
        : {}),
      ...(shippingData.manualCostOverride && shippingData.manualShippingReason
        ? { manual_shipping_reason: shippingData.manualShippingReason }
        : {}),
      // POS meta
      register_id: register_id,
      seller_user_id: user_id,
      ...this.sellerCode?.payload(),
      internal_notes: shippingData.deliveryNotes || cartState.notes || '',
      // B7 — canal que SÍ sobrevive al ticket de despacho (`order.notes`).
      notes: buildShippingNotes(cartState.notes, shippingData.deliveryNotes) || undefined,
      update_inventory: true,
      ...this.codePayload(cartState, editingOrderId ?? cartState.linkedOrderId),
      booking_ids: this.savedBookingIds(cartState),
    };

    if (creditConfig) {
      // Credit flow
      sale_data['requires_payment'] = false;
      sale_data['payment_form'] = '2'; // DIAN: crédito
      sale_data['installment_terms'] = {
        num_installments: creditConfig.num_installments,
        frequency: creditConfig.frequency,
        first_installment_date: creditConfig.first_installment_date,
        interest_rate: creditConfig.interest_rate || 0,
        initial_payment: creditConfig.initial_payment || 0,
        initial_payment_method_id: creditConfig.initial_payment_method_id,
        initial_payment_bank_account_id:
          creditConfig.initial_payment_bank_account_id,
        ...(creditConfig.initial_payment_reference
          ? { initial_payment_reference: creditConfig.initial_payment_reference }
          : {}),
      };
    } else if (paymentRequest) {
      // Pago del método elegido. Incluye contra entrega: el backend usa el
      // `processing_mode` del método para crear el pago `pending`, conservar
      // el saldo y dejar la orden en `pending_payment` hasta el recaudo.
      sale_data['requires_payment'] = true;
      sale_data['payment_form'] = '1'; // DIAN: contado
      // QUI-576 (P1-4) — el envío también va por `pos_payments`: cobra el
      // NETO a un cliente agente retenedor, igual que su preview.
      sale_data['collect_net_of_withholding'] = true;
      // B11 — cobro multimétodo de contado con envío: mismo patrón que
      // `processSaleWithPayment` (2+ tramos ⇒ `payments[]`, se omiten las
      // claves escalares de método). El collector ya impide que un tramo sea
      // contra entrega (`directMethods` excluye `CASH_ON_DELIVERY`).
      const multiPayments = (
        paymentRequest as { payments?: PosPaymentLeg[] }
      ).payments;
      // S5/S7 — abono with shipping (home reservation deposit): same rule as
      // `processSaleWithPayment`, legs even with one, plus the flag.
      const isPartialPayment =
        (paymentRequest as { is_partial_payment?: boolean }).is_partial_payment === true &&
        Array.isArray(multiPayments) &&
        multiPayments.length >= 1;
      const hasMultiPayments =
        Array.isArray(multiPayments) && (multiPayments.length >= 2 || isPartialPayment);
      if (hasMultiPayments) {
        sale_data['payments'] = multiPayments;
        if (isPartialPayment) sale_data['is_partial_payment'] = true;
      } else {
        sale_data['store_payment_method_id'] = parseInt(
          paymentRequest.paymentMethod.id,
        );
        // QUI-576 (P2-2) — sólo el efectivo informa lo recibido; sin
        // `cashReceived` el backend usa el total a cobrar (neto con retención).
        if (paymentRequest.cashReceived) {
          sale_data['amount_received'] = Number(
            parseFloat(paymentRequest.cashReceived.toString()).toFixed(2),
          );
        }
        sale_data['payment_reference'] = paymentRequest.reference || '';
        // QUI-728 (E.1) — misma cuenta de destino en la venta con envío.
        if (paymentRequest.bank_account_id != null) {
          sale_data['bank_account_id'] = paymentRequest.bank_account_id;
        }
      }
    }

    return this.postSale(this.withSchedule(sale_data, cartState), cartState).pipe(
      map((response) => {
        const data = response.data || response;
        if (data.success) {
          const mappedPayment =
            data.payment && paymentRequest
              ? {
                  ...data.payment,
                  paymentMethod: paymentRequest.paymentMethod,
                  transactionId: data.payment.transaction_id,
                }
              : undefined;

          return {
            success: true,
            order: data.order,
            payment: mappedPayment,
            // QUI-576 — la retención explica Total vs lo cobrado.
            ...(data.withholding != null ? { withholding: data.withholding } : {}),
            message: data.message,
            change: data.payment?.change,
          };
        } else {
          throw new Error(data.message || 'Error al procesar el envío');
        }
      }),
      tap(() => this.scheduledOrders?.reset()),
      catchError((error) => this.rethrowChargeError(error)),
    );
  }

  /**
   * Process credit sale (no immediate payment)
   *
   * QUI-649 — bifurcación adoptada: si la orden está adoptada, NO
   * short-circuit a un success falso. La orden existe en backend y debe
   * recibir la CxC. Hotfix post-PR-576: la rama vieja retornaba
   * `of({success: true, payment: null})` sin llamar al backend, así que
   * el fiado libre adoptado limpiaba el carrito y decía "procesado
   * correctamente" sin haber registrado la cuenta por cobrar.
   *
   * Ahora: la orden adoptada viaja al mismo endpoint con `order_id`
   * poblado y `requires_payment: false`. El backend registra la CxC
   * sobre la fila existente y devuelve el mismo shape que la ruta no
   * adoptada, así que la UI no se rompe.
   */
  processCreditSale(cartState: CartState, createdBy: string): Observable<any> {
    const sessionError = this.validateCashRegisterSession();
    if (sessionError) return sessionError;

    const user_id = this.storeContextService.getUserId();
    if (!user_id) {
      return throwError(() => new Error('Usuario no identificado.'));
    }

    const register_id = this.getRegisterId();

    if (!cartState.customer) {
      return throwError(() => new Error('Debe seleccionar un cliente.'));
    }

    // QUI-970: station lines must be scheduled with a persisted booking
    // before charging — the payments gate rejects them otherwise.
    const unscheduledStation = findUnscheduledStationLine(cartState);
    if (unscheduledStation) return throwError(() => new Error(unscheduledStation));
    const unsavedSchedule = findUnsavedScheduleOnLinkedOrder(cartState);
    if (unsavedSchedule) return throwError(() => new Error(unsavedSchedule));

    // Backend recalculates discounts from `promotion_ids` + `coupon_code`.
    // See `processSaleWithPayment` comment for full rationale.
    const credit_data: any = {
      customer_id: cartState.customer.id,
      customer_email: cartState.customer.email,
      store_id: this.getStoreId(),
      // QUI-649 — bifurcación: si la orden está adoptada, viajamos con
      // `order_id` poblado para que el backend registre la CxC sobre la
      // fila existente en vez de crear una nueva.
      order_id: cartState.linkedOrderId ?? undefined,
      items: this.mapCartItemsForPos(cartState),
      subtotal: Number(
        parseFloat(cartState.summary.subtotal.toString()).toFixed(2),
      ),
      tax_amount: Number(
        parseFloat(cartState.summary.taxAmount.toString()).toFixed(2),
      ),
      promotion_ids: this.getAppliedPromotionIds(cartState),
      total_amount: Number(
        parseFloat(cartState.summary.total.toString()).toFixed(2),
      ),
      requires_payment: false,
      register_id: register_id,
      seller_user_id: user_id,
      ...this.sellerCode?.payload(),
      internal_notes: cartState.notes || '',
      update_inventory: true,
      ...this.codePayload(cartState, cartState.linkedOrderId),
      booking_ids: this.savedBookingIds(cartState),
    };

    return this.postSale(credit_data, cartState).pipe(
      map((response) => {
        const data = response.data || response;
        if (data.success) {
          return {
            success: true,
            order: data.order,
            message: data.message,
          };
        } else {
          throw new Error(
            data.message || 'Error al procesar la venta a crédito',
          );
        }
      }),
      catchError((error) => this.rethrowChargeError(error)),
    );
  }

  /**
   * Procesar venta a crédito con términos de cuotas (desde modal de pago POS)
   */
  processCreditSaleWithTerms(
    cartState: CartState,
    creditConfig: {
      num_installments: number;
      frequency: 'weekly' | 'biweekly' | 'monthly';
      first_installment_date: string;
      interest_rate: number;
      interest_type?: string;
      initial_payment: number;
      initial_payment_method_id?: number;
      /** QUI-1159 — cuenta de destino de un abono por transferencia. */
      initial_payment_bank_account_id?: number;
      /** Optional reference of a non-cash initial payment. */
      initial_payment_reference?: string;
    },
    createdBy: string,
    creditType: 'installments' | 'free' = 'installments',
  ): Observable<any> {
    const sessionError = this.validateCashRegisterSession();
    if (sessionError) return sessionError;

    const user_id = this.storeContextService.getUserId();
    if (!user_id) {
      return throwError(() => new Error('Usuario no identificado.'));
    }

    const register_id = this.getRegisterId();

    if (!cartState.customer) {
      return throwError(() => new Error('Debe seleccionar un cliente para ventas a crédito.'));
    }

    // QUI-970: station lines must be scheduled with a persisted booking
    // before charging — the payments gate rejects them otherwise.
    const unscheduledStation = findUnscheduledStationLine(cartState);
    if (unscheduledStation) return throwError(() => new Error(unscheduledStation));
    const unsavedSchedule = findUnsavedScheduleOnLinkedOrder(cartState);
    if (unsavedSchedule) return throwError(() => new Error(unsavedSchedule));

    // Backend recalculates discounts from `promotion_ids` + `coupon_code`.
    // See `processSaleWithPayment` comment for full rationale.
    const credit_data: any = {
      customer_id: cartState.customer.id,
      customer_email: cartState.customer.email,
      store_id: this.getStoreId(),
      // QUI-649 — bifurcación adoptada (hotfix post-PR-576):
      // procesamos la CxC sobre la orden adoptada en lugar de crear
      // una nueva. Si `linkedOrderId` está presente, lo enviamos y el
      // backend registra el crédito contra esa fila.
      order_id: cartState.linkedOrderId ?? undefined,
      items: this.mapCartItemsForPos(cartState),
      subtotal: Number(
        parseFloat(cartState.summary.subtotal.toString()).toFixed(2),
      ),
      tax_amount: Number(
        parseFloat(cartState.summary.taxAmount.toString()).toFixed(2),
      ),
      promotion_ids: this.getAppliedPromotionIds(cartState),
      total_amount: Number(
        parseFloat(cartState.summary.total.toString()).toFixed(2),
      ),
      requires_payment: false,
      payment_form: '2', // DIAN: crédito
      credit_type: creditType,
      register_id: register_id,
      seller_user_id: user_id,
      ...this.sellerCode?.payload(),
      internal_notes: cartState.notes || '',
      update_inventory: true,
      ...this.codePayload(cartState, cartState.linkedOrderId),
      booking_ids: this.savedBookingIds(cartState),
      installment_terms: {
        num_installments: creditConfig.num_installments,
        frequency: creditConfig.frequency,
        first_installment_date: creditConfig.first_installment_date,
        interest_rate: creditConfig.interest_rate || 0,
        interest_type: creditConfig.interest_type || 'simple',
        initial_payment: creditConfig.initial_payment || 0,
        initial_payment_method_id: creditConfig.initial_payment_method_id,
        initial_payment_bank_account_id:
          creditConfig.initial_payment_bank_account_id,
        ...(creditConfig.initial_payment_reference
          ? { initial_payment_reference: creditConfig.initial_payment_reference }
          : {}),
      },
    };

    return this.postSale(credit_data, cartState).pipe(
      map((response) => {
        const data = response.data || response;
        if (data.success) {
          return {
            success: true,
            order: data.order,
            message: data.message,
          };
        } else {
          throw new Error(
            data.message || 'Error al procesar la venta a crédito',
          );
        }
      }),
      catchError((error) => this.rethrowChargeError(error)),
    );
  }

  /**
   * Cuerpo de un borrador («Crear orden»), sin código de vendedor. Lo comparten
   * `saveDraft` y la orden armada desde un chat (QUI-1312): una sola versión de
   * qué viaja por línea, promoción y envío.
   */
  buildDraftPayload(
    cartState: CartState,
    user_id: ReturnType<StoreContextService['getUserId']>,
    customerAlias?: string,
    shipping?: PosShippingSaleData | null,
    takeawayOrder = false,
  ): Record<string, any> {
    const register_id = this.getRegisterId(); // Optional for drafts

    // Drafts: backend still recalculates discounts when saved.
    // See `processSaleWithPayment` comment for the rationale.
    // `customer` is optional — POS drafts can be anonymous (Consumidor
    // Final). When present, link to the customer row; when missing, the
    // backend stores the order with `customer_id = null`.
    // QUI-737 (B.4) — el alias es una tercera identidad ("sin cliente formal"):
    // mutuamente excluyente con customer_id; nunca ''.
    const customer = cartState.customer;
    const effectiveAlias = (customerAlias ?? '').trim() || undefined;
    return {
      ...(customer?.id ? { customer_id: customer.id } : {}),
      ...(effectiveAlias && !customer?.id ? { customer_alias: effectiveAlias } : {}),
      ...(customer?.email ? { customer_email: customer.email } : {}),
      store_id: this.getStoreId(),
      items: this.mapCartItemsForPos(cartState, takeawayOrder),
      subtotal: Number(cartState.summary.subtotal.toFixed(2)),
      tax_amount: Number(cartState.summary.taxAmount.toFixed(2)),
      promotion_ids: this.getAppliedPromotionIds(cartState),
      // QUI-audit-round-1: el backend recalcula el descuento a partir de
      // `promotion_ids` + `coupon_code` y es la fuente de verdad; sin esto, el cupn
      // se perdía al guardar el borrador y reaparecía como `coupon_code = null`.
      coupon_id: cartState.appliedCoupon?.id || null,
      coupon_code: cartState.appliedCoupon?.code ?? null,
      total_amount: Number(
        (cartState.summary.total + (shipping?.shippingCost ?? 0)).toFixed(2),
      ),
      is_draft: true,
      requires_payment: false,
      // Claves de envío (solo cuando el borrador nace del wizard de Envío).
      ...(shipping
        ? {
            delivery_type: shipping.deliveryType,
            shipping_method_id: shipping.shippingMethodId,
            shipping_cost: Number(shipping.shippingCost.toFixed(2)),
            shipping_address_snapshot: shipping.shippingAddress,
            ...(!effectiveAlias && shipping.shippingAddressId
              ? { shipping_address_id: shipping.shippingAddressId }
              : {}),
            ...(posShippingRateIdForPayload(shipping) != null
              ? { shipping_rate_id: posShippingRateIdForPayload(shipping) }
              : {}),
            ...(shipping.manualCostOverride
              ? { manual_shipping_price: shipping.manualShippingPrice }
              : {}),
            ...(shipping.manualCostOverride && shipping.manualShippingReason
              ? { manual_shipping_reason: shipping.manualShippingReason }
              : {}),
          }
        : {}),
      ...(register_id ? { register_id } : {}),
      seller_user_id: user_id,
      internal_notes: shipping?.deliveryNotes || cartState.notes || '',
      // B7 — el borrador también debe conservar la nota de envío en el canal
      // que el ticket de despacho lee (`order.notes`), no solo en
      // `internal_notes` (reescrita luego como metadata JSON).
      notes: buildShippingNotes(cartState.notes, shipping?.deliveryNotes) || undefined,
      update_inventory: false,
    };
  }

  /**
   * Guardar borrador de orden
   */
  /**
   * Guarda el carrito como borrador (`is_draft: true`, sin pago).
   *
   * `shipping` es el contexto del wizard de Envío. Sin él, un borrador
   * guardado DESDE ese wizard nacía como orden de mostrador: método, costo,
   * dirección y notas de envío se perdían en silencio y la orden quedaba sin
   * forma de despacharse. Cuando viene, el borrador persiste las mismas claves
   * que `processShippingSale` y el total incluye el costo del envío.
   */
  saveDraft(
    cartState: CartState,
    createdBy: string,
    customerAlias?: string,
    shipping?: PosShippingSaleData | null,
  ): Observable<any> {
    // Drafts are NOT transactional — no cash register session required.
    if (shipping?.manualCostOverride &&
      (shipping.manualShippingPrice == null ||
        !Number.isFinite(shipping.manualShippingPrice) || shipping.manualShippingPrice < 0)) {
      return throwError(() => new Error('Calcula el costo manual de envío antes de guardar.'));
    }
    const user_id = this.storeContextService.getUserId();
    if (!user_id) {
      return throwError(() => new Error('Usuario no identificado.'));
    }

    // QUI-1089: a draft also creates the station booking with the order, so
    // the "station + add-ons" rule applies here too.
    const stationWithOptions = stationBookingWithOptionsBlocker(cartState);
    if (stationWithOptions) return throwError(() => new Error(stationWithOptions));

    return this.http.post<any>(this.apiUrl, {
      ...this.buildDraftPayload(cartState, user_id, customerAlias, shipping),
      ...this.sellerCode?.payload(),
    }).pipe(
      map((response) => {
        const data = response.data || response;
        if (data.success) {
          return {
            success: true,
            order: data.order,
            message: data.message,
            // QUI-1484 — presente si el servidor se encargó de enviarla a cocina.
            ...(data.kitchen_auto_fire && { kitchen_auto_fire: data.kitchen_auto_fire }),
          };
        } else {
          throw new Error(data.message || 'Error al guardar el borrador');
        }
      }),
      catchError((error) => this.rethrowChargeError(error)),
    );
  }

  private processCashPayment(request: PaymentRequest): PaymentResponse {
    if (!request.cashReceived || request.cashReceived < request.amount) {
      return { success: false, message: 'El monto recibido es insuficiente' };
    }

    const change = request.cashReceived - request.amount;
    const transactionId = this.generateTransactionId();

    this.saveTransaction({
      id: transactionId,
      orderId: request.orderId,
      amount: request.amount,
      paymentMethod: request.paymentMethod,
      status: 'completed',
      createdAt: new Date(),
      details: {
        amountReceived: request.cashReceived,
        change: change,
      },
    });

    return {
      success: true,
      transactionId,
      message: 'Pago en efectivo procesado correctamente',
      change,
    };
  }

  private processCardPayment(request: PaymentRequest): PaymentResponse {
    if (!request.reference || request.reference.length !== 4) {
      return {
        success: false,
        message: 'Los últimos 4 dígitos son requeridos',
      };
    }

    const transactionId = this.generateTransactionId();

    this.saveTransaction({
      id: transactionId,
      orderId: request.orderId,
      amount: request.amount,
      paymentMethod: request.paymentMethod,
      status: 'completed',
      createdAt: new Date(),
      reference: request.reference,
      details: {
        last4Digits: request.reference,
        cardType: 'Visa/Mastercard',
        authCode: this.generateAuthCode(),
        transactionId,
      },
    });

    return {
      success: true,
      transactionId,
      message: 'Pago con tarjeta procesado correctamente',
    };
  }

  private processTransferPayment(request: PaymentRequest): PaymentResponse {
    if (!request.reference) {
      return {
        success: false,
        message: 'El número de referencia es requerido',
      };
    }

    const transactionId = this.generateTransactionId();

    this.saveTransaction({
      id: transactionId,
      orderId: request.orderId,
      amount: request.amount,
      paymentMethod: request.paymentMethod,
      status: 'completed',
      createdAt: new Date(),
      reference: request.reference,
    });

    return {
      success: true,
      transactionId,
      message: 'Transferencia procesada correctamente',
    };
  }

  /**
   * QUI-649 — Charge an adopted order directly. The order already exists in
   * the backend (auto-created by `POST /store/reservations`); we never call
   * `/store/payments/pos` because that endpoint creates a new order on top
   * of the existing one. Instead we hit `POST /store/payments` which is the
   * "Process payment for existing order" endpoint.
   *
   * Response shape is normalized to match the legacy `/store/payments/pos`
   * envelope (`{ success, order, payment, message, change, nextAction }`) so
   * the POS UI doesn't need to know which branch ran.
   *
   * MULTIMÉTODO (B15.2) — `POST /store/payments` (`CreatePaymentDto`) NO
   * declara `payments[]`; con 2+ tramos esta función ahora enruta a
   * `POST /store/orders/:id/flow/pay` (`PayOrderDto.payments`, el MISMO
   * endpoint que `pos-payment-step.component.ts` ya usa para el borrador
   * reabierto — ver su rama `editingOrderId`). `OrderFlowService.payOrder`
   * cierra la mesa por su cuenta (`projectPaidOrderToTable`, resuelto desde
   * `table_sessions.findFirst({order_id, closed_at: null})`), así que NO
   * hace falta reenviar `tableSessionId`/`tableId` en esta rama — a
   * diferencia de `/store/payments`, que sí los necesita en `metadata`
   * porque no conoce la orden por dentro.
   * Con 1 tramo se conserva el camino escalar de siempre (sin cambios).
   */
  private chargeAdoptedOrder(
    cartState: CartState,
    paymentRequest: PaymentRequest,
    user_id: string,
    register_id: string | null,
    tableSessionId?: number | null,
    tableId?: number | null,
    previousTipOnOrder?: boolean,
  ): Observable<any> {
    const orderId = cartState.linkedOrderId as number;
    const orderNumber = cartState.linkedOrderNumber;

    // A failed digital attempt can leave both a persisted tip and a pending
    // reservation while the POS cart still shows the untipped product total.
    // Read the authoritative order before any zero-tip adopted charge: never
    // start another tender against a pending provider charge, and clear an old
    // tip through flow/pay rather than the legacy endpoint (which has no tip
    // contract and could collect an invisible residual balance).
    if (previousTipOnOrder === undefined) {
      const hasNewTip = paymentRequest.tip_amount != null && paymentRequest.tip_amount > 0;
      return this.whenOrderSaved(cartState, orderId, (order) => {
        const blocker = returnedMoneyBlocker(order);
        if (blocker) return throwError(() => new Error(blocker));
        // Monedero o Wompi con el mismo medio retoman su propio cobro pendiente.
        const resumes = ['wallet', 'wompi'].includes(paymentRequest.paymentMethod.type);
        const pendingDigital = !hasNewTip && order?.payments?.find((payment) =>
          payment.state === 'pending' &&
          !(resumes && payment.store_payment_method_id === Number(paymentRequest.paymentMethod.id)) &&
          ['wallet', 'wompi', 'addi'].includes(
            payment.store_payment_method?.system_payment_method?.type ?? '',
          ));
        if (pendingDigital) {
          return throwError(() => new Error(
            `El cobro digital #${pendingDigital.id} sigue pendiente. Confírmalo o cancélalo desde el detalle de la orden antes de cambiar la propina o el medio de pago.`,
          ));
        }
        return this.chargeAdoptedOrder(cartState, paymentRequest, user_id,
          register_id, tableSessionId, tableId, Number(order?.tip_amount ?? 0) > 0);
      });
    }

    const multiPayments = (
      paymentRequest as { payments?: PosPaymentLeg[] }
    ).payments;
    const tipFields = paymentRequest.tip_amount != null && paymentRequest.tip_amount > 0
      ? {
          tip_amount: paymentRequest.tip_amount,
          tip_type: paymentRequest.tip_type,
          tip_value: paymentRequest.tip_value,
          tip_waiter_id: paymentRequest.tip_waiter_id,
        }
      : { tip_amount: 0, tip_type: 'fixed' as const, tip_value: 0 };
    if (Array.isArray(multiPayments) && multiPayments.length >= 2) {
      return this.ordersService
        .flowPayOrder(String(orderId), {
          // Requerido por `PayOrderDto` aunque `payments[]` gana en el
          // cálculo (`normalizePaymentLegs`): se manda el del primer tramo.
          store_payment_method_id: multiPayments[0].store_payment_method_id,
          payment_type: 'direct',
          payments: multiPayments,
          ...this.sellerCode?.payload(),
          ...tipFields,
        } as any)
        .pipe(
          map((response: any) => {
            const data = response ?? {};
            const payment = data.payment;
            return {
              success: true,
              order: {
                id: orderId,
                order_number: orderNumber,
                status: data.order?.state,
                ...savedSaleTotals(data.order),
              },
              payment: payment
                ? {
                    ...payment,
                    paymentMethod: paymentRequest.paymentMethod,
                    transactionId: payment.transaction_id ?? payment.transactionId,
                  }
                : undefined,
              payments: data.payments,
              message: data.message ?? 'Pago aplicado a la orden adoptada',
              change: payment?.change ?? data.change,
              nextAction: payment?.nextAction ?? data.nextAction,
              ...(data.awaiting_transfer === true && { awaiting_transfer: true }),
            };
          }),
          // Sin gate de caja el `flow/pay` rechaza con
          // `CASH_SESSION_REQUIRED_001`: se abre el modal de apertura pero el
          // error se relanza intacto (el llamador ya lee el wrapper).
          catchError((error) => {
            this.emitSessionRequiredIfCashGate(error);
            return throwError(() => error);
          }),
        );
    }

    // También sin propina: `/store/payments` no lleva a la pasarela el monedero ni las
    // credenciales de Wompi, así que ese cobro nunca entraba.
    if (paymentRequest.paymentMethod.type === 'wallet' ||
        paymentRequest.paymentMethod.type === 'wompi') {
      return this.processExistingDigitalTip(cartState, paymentRequest, orderId);
    }

    // `/store/payments` has no tip contract. Direct methods can instead use
    // flow/pay, which recalculates the order balance with the tip before charge.
    // Gateway/ON_DELIVERY methods need the existing payment processor metadata,
    // so never silently discard their tip or send it to an unsupported DTO.
    if ((paymentRequest.tip_amount != null && paymentRequest.tip_amount > 0) || previousTipOnOrder) {
      const methodType = paymentRequest.paymentMethod.type;
      const processingMode = (paymentRequest.paymentMethod.original as any)
        ?.system_payment_method?.processing_mode;
      if (processingMode != null && processingMode !== 'DIRECT') {
        return throwError(() => new Error(
          'Este método no permite agregar propina al cobrar una orden ya creada. Usa efectivo o tarjeta, o cobra la propina por separado.',
        ));
      }
      const directTipPayment: Parameters<StoreOrdersService['flowPayOrder']>[1] & {
        bank_account_id?: number;
      } = {
        store_payment_method_id: Number(paymentRequest.paymentMethod.id),
        payment_type: 'direct',
        amount_received: paymentRequest.cashReceived,
        payment_reference: paymentRequest.reference,
        ...(methodType === 'bank_transfer' && paymentRequest.bank_account_id != null
          ? { bank_account_id: paymentRequest.bank_account_id }
          : {}),
        ...this.sellerCode?.payload(),
        ...tipFields,
      };
      return this.ordersService.flowPayOrder(String(orderId), directTipPayment).pipe(map((response: any) => ({
        success: true,
        order: {
          id: orderId,
          order_number: orderNumber,
          status: response?.order?.state,
          ...savedSaleTotals(response?.order),
        },
        payment: response?.payment,
        message: response?.message ?? 'Pago aplicado a la orden',
        change: response?.change ?? response?.payment?.change,
        ...(response?.awaiting_transfer === true && { awaiting_transfer: true }),
      }),
      // Igual que la rama multimétodo: abrir caja ante
      // `CASH_SESSION_REQUIRED_001` sin alterar el error.
      catchError((error) => {
        this.emitSessionRequiredIfCashGate(error);
        return throwError(() => error);
      })));
    }

    const amount = Number(cartState.summary.total.toFixed(2));
    // Hotfix post-PR-576: el valor hardcoded 'COP' rompía tiendas con
    // otra currency. Usar la currency que el carrito ya trae, con
    // fallback a 'COP' solo si por algún motivo el cart state no la
    // expone (compatibilidad hacia atrás).
    const currency =
      (cartState.summary as any).currency ||
      (cartState as any).currency ||
      'COP';

    const paymentPayload = {
      orderId,
      amount,
      currency,
      storePaymentMethodId: parseInt(paymentRequest.paymentMethod.id, 10),
      storeId: Number(this.storeContextService.getStoreId() ?? 0),
      customerId: cartState.customer?.id
        ? Number(cartState.customer.id)
        : undefined,
      // QUI-728 (E.1) — `CreatePaymentDto` declara `bank_account_id` en
      // snake_case (el resto del DTO es camelCase); `forbidNonWhitelisted` lo
      // acepta solo con ese nombre exacto. Va a nivel raíz, no en `metadata`,
      // porque el gateway lo resuelve y valida antes de invocar al processor.
      ...(paymentRequest.bank_account_id != null
        ? { bank_account_id: paymentRequest.bank_account_id }
        : {}),
      ...this.sellerCode?.payload(),
      // Hotfix post-PR-576: la firma del helper ignoraba tableSessionId
      // y tableId, así que los pagos sobre órdenes adoptadas con mesa
      // abierta nunca cerraban la mesa en backend. Propagamos ambos.
      //
      // CP-POS-MODAL-SCOPE-001 / Phase F.3 — `POST /store/payments` usa
      // `forbidNonWhitelisted`, así que no se puede mandar `tableSessionId` /
      // `tableId` como keys de primer nivel (rechaza 400 SYS_VALIDATION_001).
      // Los anidamos en `metadata` para que el backend los consuma como
      // snake_case en el evento de cierre de mesa, no como body-level fields.
      //
      // `metadata` es carga OPACA de auditoría y su contrato está CERRADO en
      // `PaymentMetadataDto` (backend): una llave no declarada se rechaza con
      // 400. Aquí ya NO viaja `is_pos_payment`: esa bandera desactivaba en el
      // servidor la validación de orden y la compuerta anti-sobrepago, o sea
      // que el cliente elegía qué validaciones corrían. El cobro de orden
      // adoptada no la necesita — su monto es el saldo pendiente de la orden,
      // que es justo lo que el servidor valida.
      metadata: {
        is_adopted_order: true,
        register_id,
        seller_user_id: user_id,
        cash_received: paymentRequest.cashReceived,
        ...(tableSessionId != null ? { table_session_id: tableSessionId } : {}),
        ...(tableId != null ? { table_id: tableId } : {}),
      },
      returnUrl: window.location.origin + '/pos/payment-callback',
    };

    return this.posApi.processPaymentForExistingOrder(paymentPayload).pipe(
      map((response: any) => {
        const data = response?.data ?? response;
        const payment = data?.payment ?? data;
        // El procesador deja la transferencia `pending` hasta verificarla en Pagos.
        const status = payment?.data?.status ?? payment?.status ?? payment?.state;
        const awaitsTransfer =
          paymentRequest.paymentMethod.type === 'bank_transfer' && status === 'pending';
        // El servidor responde bien aunque el procesador no haya recibido el dinero.
        const rejected = payment?.data?.success === false ||
          ['failed', 'cancelled'].includes(status);
        if (rejected || (!awaitsTransfer && ['pending', 'authorized'].includes(status))) {
          return {
            success: false,
            message: rejected
              ? payment?.data?.message || 'El pago no se aprobó y la orden sigue sin cobrar.'
              : 'El pago quedó pendiente de confirmar. Revisa la orden antes de cobrar otra vez.',
          };
        }
        return {
          success: true,
          ...(awaitsTransfer && { awaiting_transfer: true }),
          order: {
            id: orderId,
            order_number: orderNumber,
            // State on the wire: the backend transitioned the order off
            // `created` once the payment succeeded, but the exact new state
            // depends on the order flow (paid, processing, etc.). The UI
            // re-fetches via `getOrderById` when it needs the authoritative
            // value.
            status: data?.order?.state,
          },
          payment: payment
            ? {
                ...payment,
                paymentMethod: paymentRequest.paymentMethod,
                transactionId: payment.transaction_id ?? payment.transactionId,
              }
            : undefined,
          message: data?.message ?? 'Pago aplicado a la orden adoptada',
          change: payment?.change,
          nextAction: payment?.nextAction ?? data?.nextAction,
        };
      }),
      catchError((error) => this.rethrowChargeError(error)),
    );
  }

  /**
   * flow/pay owns the existing order's tip, draft promotion and one pending
   * payment reservation. The processor endpoint consumes THAT row only; a
   * second gateway payment must never be created for this charge.
   */
  processExistingDigitalTip(
    cartState: CartState,
    paymentRequest: PaymentRequest,
    orderId: number,
  ): Observable<PosSalePaymentResponse> {
    const methodType = paymentRequest.paymentMethod.type;
    if (methodType !== 'wallet' && methodType !== 'wompi') {
      return throwError(() => new Error('Este medio no usa cobro digital reservado.'));
    }
    const walletId = paymentRequest.metadata?.walletId;
    if (methodType === 'wallet' && (!walletId || walletId <= 0)) {
      return throwError(() => new Error('Selecciona el monedero del cliente antes de cobrar.'));
    }
    const wompiMethod = paymentRequest.metadata?.wompiPaymentMethod;
    if (methodType === 'wompi' && !wompiMethod) {
      return throwError(() => new Error('Selecciona cómo pagará el cliente con Wompi.'));
    }

    const tipFields = paymentRequest.tip_amount != null && paymentRequest.tip_amount > 0
      ? {
          tip_amount: paymentRequest.tip_amount,
          tip_type: paymentRequest.tip_type,
          tip_value: paymentRequest.tip_value,
          tip_waiter_id: paymentRequest.tip_waiter_id,
        }
      : { tip_amount: 0, tip_type: 'fixed' as const, tip_value: 0 };
    return this.ordersService.flowPayOrder(String(orderId), {
      store_payment_method_id: Number(paymentRequest.paymentMethod.id),
      payment_type: 'online',
      ...this.sellerCode?.payload(),
      ...tipFields,
    }).pipe(
      // A timeout after reservation is ambiguous: never create a second row.
      // flow/pay returns the existing payment id in its typed conflict; resume
      // that same server-owned reservation with the same payment method.
      catchError((error: any) => {
        this.emitSessionRequiredIfCashGate(error);
        const details = error?.details as Record<string, unknown> | undefined;
        const existingId = Number(details?.['payment_id']);
        if (details?.['stage'] === 'digital_payment_pending' &&
            Number.isSafeInteger(existingId) && existingId > 0) {
          return this.ordersService.getOrderById(String(orderId)).pipe(switchMap((order) => {
            const pending = order.payments?.find((payment) =>
              payment.id === existingId && payment.state === 'pending');
            const sameTip = Math.round(Number(order.tip_amount ?? 0) * 100) ===
              Math.round(Number(paymentRequest.tip_amount ?? 0) * 100);
            if (!pending || !sameTip ||
                pending.store_payment_method_id !== Number(paymentRequest.paymentMethod.id)) {
              return throwError(() => new Error(
                `El cobro digital #${existingId} sigue pendiente con otro medio o importe. Consulta la orden antes de cambiar la propina o volver a cobrar.`,
              ));
            }
            return of({ order: { state: 'pending_payment', ...savedSaleTotals(order) },
              payment: { id: existingId } } as any);
          }));
        }
        return throwError(() => error);
      }),
      switchMap((reserved) => {
        const reservedPayment = reserved?.payment as
          | (typeof reserved.payment & { id?: number })
          | undefined;
        const paymentId = Number(reservedPayment?.id);
        if (!Number.isSafeInteger(paymentId) || paymentId <= 0) {
          return throwError(() => new Error(
            'La orden quedó pendiente, pero no recibimos el identificador del cobro. Actualiza la orden antes de reintentar.',
          ));
        }
        return this.posApi.processReservedPosPayment(paymentId, methodType === 'wallet'
          ? { wallet_id: walletId }
          : {
              wompi_payment_method: wompiMethod,
              returnUrl: window.location.origin + '/pos/payment-callback',
        }).pipe(map((response) => {
          const result = response?.data ?? response;
          const payment = result?.payment;
          const state = String(payment?.state ?? 'pending');
          const pending = state === 'pending' || state === 'authorized';
          const settled = state === 'succeeded' || state === 'captured';
          const nextAction = pending && methodType === 'wompi'
            ? result?.nextAction ?? { type: 'await' as const }
            : result?.nextAction;
          return {
            success: settled || (pending && methodType === 'wompi'),
            order: {
              id: orderId,
              order_number: cartState.linkedOrderNumber,
              status: reserved?.order?.state,
              ...savedSaleTotals(reserved?.order),
            },
            payment: payment
              ? { ...payment, paymentMethod: paymentRequest.paymentMethod,
                  transactionId: payment.transaction_id }
              : undefined,
            nextAction,
            message: pending && methodType === 'wallet'
              ? 'El cobro del monedero está pendiente de conciliación. No intentes cobrar otra vez esta orden; consulta el detalle del pago.'
              : result?.message,
          } satisfies PosSalePaymentResponse;
        }), catchError((error: unknown) => {
          const { errorCode, userMessage } = parseApiError(error);
          const wrapped = new Error(
            // It may still be paid: retrying right away is not the way out (QUI-1405).
            errorCode === 'PAY_GATEWAY_CHARGE_IN_PROGRESS_001'
              ? userMessage
              : `La orden tiene el cobro digital #${paymentId} reservado, pero no pudimos confirmar su resultado. Puedes reintentar Cobrar: se retomará ese mismo pago, sin crear otro. Si persiste, consulta el detalle de la orden antes de cobrar por otro medio.`,
          ) as Error & { cause: unknown };
          wrapped.cause = error;
          return throwError(() => wrapped);
        }));
      }),
    );
  }

  private processDigitalWalletPayment(
    request: PaymentRequest,
  ): PaymentResponse {
    if (!request.reference) {
      return { success: false, message: 'La referencia de pago es requerida' };
    }

    const transactionId = this.generateTransactionId();

    this.saveTransaction({
      id: transactionId,
      orderId: request.orderId,
      amount: request.amount,
      paymentMethod: request.paymentMethod,
      status: 'completed',
      createdAt: new Date(),
      reference: request.reference,
    });

    return {
      success: true,
      transactionId,
      message: 'Pago con billetera digital procesado correctamente',
    };
  }

  private saveTransaction(transaction: Transaction): void {
    this.transactions.push(transaction);
  }

  private generateTransactionId(): string {
    return (
      'TXN' + Date.now() + Math.random().toString(36).slice(2, 11).toUpperCase()
    );
  }

  private generateAuthCode(): string {
    return Math.random().toString(36).slice(2, 10).toUpperCase();
  }

  getTransactionHistory(): Observable<Transaction[]> {
    return of(
      this.transactions.sort(
        (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
      ),
    );
  }

  refundTransaction(transactionId: string): Observable<PaymentResponse> {
    const transaction = this.transactions.find((t) => t.id === transactionId);
    if (!transaction) {
      return throwError(() => new Error('Transacción no encontrada'));
    }

    if (transaction.status === 'refunded') {
      return throwError(
        () => new Error('La transacción ya ha sido reembolsada'),
      );
    }

    transaction.status = 'refunded';

    return of({
      success: true,
      transactionId: 'REF' + Date.now(),
      message: 'Reembolso procesado correctamente',
    }).pipe(delay(1000));
  }

  /**
   * Get PSE financial institutions from Wompi
   */
  getPseFinancialInstitutions(): Observable<any[]> {
    return this.http
      .get<any>(`${environment.apiUrl}/store/payments/wompi/financial-institutions`)
      .pipe(map((res: any) => res.data || []));
  }

  /**
   * Get payment status (for polling async Wompi payments)
   */
  getPaymentStatus(paymentId: string): Observable<any> {
    return this.http.get<any>(
      `${environment.apiUrl}/store/payments/${paymentId}/status`,
    );
  }

  /**
   * Force-confirm a POS Wompi payment.
   *
   * Calls the backend confirm endpoint which polls Wompi for the canonical
   * transaction state and applies it through the shared webhook handler.
   * The endpoint is idempotent: terminal-state payments return immediately
   * with `alreadyConfirmed: true`.
   *
   * Used by:
   *  - The POS polling loop (every 5s while payment is pending).
   *  - The "Verificar pago ahora" manual button.
   */
  confirmWompiPayment(paymentId: number): Observable<{
    state: string;
    transactionId: string | null;
    alreadyConfirmed: boolean;
    message?: string;
  }> {
    return this.http
      .post<any>(
        `${environment.apiUrl}/store/payments/pos/confirm-wompi-payment/${paymentId}`,
        {},
      )
      .pipe(
        map((res) => {
          // Backend ResponseService.success wraps payload in { success, data, message }.
          const inner = res?.data ?? res;
          return {
            state: inner?.state ?? 'pending',
            transactionId: inner?.transactionId ?? null,
            alreadyConfirmed: !!inner?.alreadyConfirmed,
            message: inner?.message,
          };
        }),
      );
  }

  /**
   * Get current store ID
   */
  private getStoreId(): number {
    return this.storeContextService.getStoreIdOrThrow();
  }
}
