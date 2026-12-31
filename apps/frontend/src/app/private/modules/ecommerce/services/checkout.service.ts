import type { AddiCustomer } from '../../../../shared/utils/addi-customer.util';
import { Injectable, signal } from '@angular/core';
import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Observable, of } from 'rxjs';
import { catchError, map, shareReplay, tap } from 'rxjs/operators';
import { TenantFacade } from '../../../../core/store/tenant/tenant.facade';
import { environment } from '../../../../../environments/environment';

export interface PaymentMethod {
  id: number;
  name: string;
  type: string;
  provider: string;
  processing_mode: 'DIRECT' | 'ONLINE' | 'ON_DELIVERY';
  logo_url: string | null;
  min_amount: number | null;
  max_amount: number | null;
  payment_instructions?: {
    bank_name?: string;
    account_holder?: string;
    account_number?: string;
    account_type?: string;
    instructions?: string;
    voucher_instructions?: string;
    redemption_phone?: string;
    notes?: string;
  };
}

export interface BankAccountOption {
  id: number;
  name: string | null;
  bank_name: string;
  account_number: string;
  /** Llave Bre-B, si la tienda la tiene (QUI-1461). */
  bre_b_key?: string | null;
  image_url: string | null;
}

/**
 * Subconjunto de `ecommerce.checkout` del domain config que consume el
 * storefront. `require_payment_receipt` llega por el canal existente
 * (`PublicDomainsService` expone `ecommerce` completo en el domain config,
 * sin endpoint nuevo). Ausente ⇒ comprobante opcional.
 */
export interface EcommerceCheckoutSettings {
  require_registration?: boolean;
  whatsapp_checkout?: boolean;
  require_payment_receipt?: boolean;
}

export interface BookingSelection {
  product_id: number;
  product_variant_id?: number;
  station_id?: number;
  date: string;
  /** Omitted for a day-long service: the backend books whole days (QUI-1090 F3-1). */
  start_time?: string;
  end_time?: string;
  /**
   * Opcionales: cuando el cliente eligió proveedor en el flujo
   * `BookingComponent`, los propagamos para que el resumen del checkout
   * pueda mostrar quién lo va a atender sin obligarlo a re-picar.
   */
  provider_id?: number;
  provider_name?: string;
  /**
   * Modalidad de la reserva propagada desde `BookingComponent`:
   *   - `'shop'`: el cliente va al local del proveedor.
   *   - `'home'`: el proveedor va a la dirección del cliente.
   * Si el cliente eligió "a domicilio", `service_address_id` apunta a la
   * dirección snapshot usada para la reserva.
   */
  service_location_type?: 'shop' | 'home';
  service_address_id?: number;
  service_address_label?: string;
  /** Group package (plan): people and chosen event; the server resolves the price. */
  pax_adults?: number;
  pax_children?: number;
  departure_id?: number;
  /** Customer note typed in the booking flow; sent as the booking's `notes`. */
  notes?: string;
}

export interface GuestCheckoutCustomer {
  first_name?: string;
  last_name?: string;
  email?: string;
  phone?: string;
  document_type?: string;
  document_number?: string;
  /** QUI-1227: razón social para la factura electrónica de una empresa. */
  legal_name?: string;
  /** Tipo de persona elegido; ausente = el servidor lo deduce del documento. */
  person_type?: 'NATURAL' | 'JURIDICA';
}

export interface CheckoutShippingAddress {
  address_line1: string;
  address_line2?: string;
  city: string;
  state_province?: string;
  country_code: string;
  postal_code?: string;
  phone_number?: string;
  /** Exact GPS coordinates captured via the map picker (opt-in). */
  latitude?: number | null;
  longitude?: number | null;
}

export interface CheckoutRequest {
  shipping_address_id?: number;
  shipping_address?: CheckoutShippingAddress;
  shipping_method_id?: number;
  shipping_rate_id?: number;
  /** Envío mostrado al confirmar; el servidor avisa si ya no es ese. */
  quoted_shipping_cost?: number;
  /**
   * Requerido en el checkout normal. Se omite por completo (undefined) en el
   * fallback WhatsApp (`pending_shipping_assignment:true`): la orden nace sin
   * pago porque el total real todavía no incluye el envío. También con
   * `pending_payment_agreement`.
   */
  payment_method_id?: number;
  notes?: string;
  bookings?: BookingSelection[];
  items?: Array<{
    product_id: number;
    product_variant_id?: number;
    quantity: number;
    /**
     * Presentación de venta elegida (`price_tiers.id`). Sin ella el backend
     * resuelve la presentación por defecto y el pedido sale al precio
     * unitario, no al del paquete que eligió el comprador.
     *
     * Viaja SIN riesgo dentro del `FormData`: `checkout()` serializa el
     * request COMPLETO con `JSON.stringify(request)` bajo la clave `data`, es
     * decir recorre el objeto genéricamente y no una lista fija de campos.
     */
    price_tier_id?: number;
    /**
     * Adiciones elegidas (`product_options.id`). El servidor valida las reglas
     * y recalcula el precio; el cliente NUNCA envía el delta.
     */
    option_ids?: number[];
  }>;
  /**
   * Día y franja del pedido programado (valores de una franja de
   * `GET /ecommerce/scheduled-orders/availability`). Se omite cuando la tienda
   * no usa pedidos programados.
   */
  schedule?: {
    start: string;
    end: string;
    fulfillment_type?: 'pickup' | 'delivery';
  };
  guest_customer?: GuestCheckoutCustomer;
  /** QUI-1217: permisos de marketing del comprador (invitado o con sesión). */
  contact_consent?: boolean;
  smart_ads_consent?: boolean;
  /**
   * Optional coupon code typed by the customer. Backend validates against
   * {@link CouponsService.validate} and rejects the checkout if invalid.
   * The frontend NEVER sends precomputed totals.
   */
  coupon_code?: string;
  /**
   * ID de la cuenta bancaria destino para `bank_transfer`/`voucher`. Backend
   * resuelve y valida con `resolveAndValidateBankAccount`. Omitir (undefined)
   * para métodos que no requieren cuenta; pasar `null` explícito cuando el
   * usuario eligió un método con cuentas configuradas pero ninguna quedó
   * disponible.
   */
  bank_account_id?: number | null;
  /**
   * CP-tienda-checkout-whatsapp: `'whatsapp'` cuando la orden se finaliza con
   * "Finalizar por WhatsApp". Recorre el mismo núcleo del backend; solo el
   * post-éxito del frontend cambia (resumen + `wa.me` con automensaje).
   */
  channel?: 'ecommerce' | 'whatsapp';
  /**
   * checkout-whatsapp-location-fallback: `true` cuando el comprador no pudo
   * ubicarse en el mapa (permiso de geolocalización denegado/no soportado, o
   * el GPS falló) y confirma enviar su pedido al WhatsApp de la tienda en
   * vez de seguir intentando. Requiere `channel:'whatsapp'`; el backend
   * fuerza `delivery_type='other'`, omite `shipping_method_id` /
   * `shipping_rate_id` / `payment_method_id` (no se crea fila de pago ni se
   * emite factura), y la tienda completa el envío después con
   * `PATCH /store/orders/:id/shipping`.
   */
  pending_shipping_assignment?: boolean;
  /**
   * La tienda no tiene forma de pago para esta entrega: el pedido lleva su
   * envío real y el pago se acuerda por WhatsApp. Exige `channel: 'whatsapp'`.
   */
  pending_payment_agreement?: boolean;
}

export interface CheckoutResponse {
  order_id: number;
  order_number: string;
  total: number;
  state: string;
  message: string;
  /** QUI-1492: un premio dejó el pedido en $0; se confirma sin abrir la pasarela. */
  nothing_to_pay?: boolean;
  public_order_token?: string | null;
  invoice_data_token?: string | null;
  invoice_id?: number | null;
  // Backend-authoritative totals — the frontend renders these instead of
  // recomputing on its own to avoid drift.
  subtotal?: number;
  tax_amount?: number;
  discount_amount?: number;
  promotion_discount?: number;
  coupon_discount?: number;
  shipping_cost?: number;
  /** Suma de líneas con impuesto incluido (lo que vio el cliente). */
  subtotal_gross?: number;
  /**
   * CP-tienda-checkout-whatsapp: líneas de la orden creada (para el resumen y
   * el automensaje de WhatsApp, armados desde lo realmente comprado).
   */
  items?: Array<{
    name: string;
    variant_sku: string | null;
    /** Atributos de la variante (JSON o texto); el mensaje los prefiere al SKU. */
    variant_attributes?: string | null;
    /** Nombres de las adiciones cobradas en la línea. */
    addons?: string[];
    quantity: number;
    unit_price: number;
    total_price: number;
    /** Precio con impuesto incluido (lo que vio el cliente). */
    unit_price_gross?: number;
    total_price_gross?: number;
    cancelled_at?: string | null;
  }>;
  channel?: 'ecommerce' | 'whatsapp';
}

/**
 * Pedido directo por WhatsApp (`POST /ecommerce/checkout/whatsapp`): el botón
 * de WhatsApp del carrito y de su barra crea la orden sin pasar por el
 * checkout, como antes de CP-tienda-checkout-whatsapp. Mismo contrato que el
 * endpoint (sin pago, sin adiciones ni reservas).
 */
export interface WhatsappCheckoutRequest {
  notes?: string;
  items?: Array<{
    product_id: number;
    product_variant_id?: number;
    quantity: number;
    /** Ver `CheckoutRequest.items.price_tier_id`. */
    price_tier_id?: number;
    notes?: string;
  }>;
  shipping_method_id?: number;
  shipping_rate_id?: number;
  /** Envío mostrado al confirmar; el servidor avisa si ya no es ese. */
  quoted_shipping_cost?: number;
  /** Dirección guardada elegida (solo con sesión); manda sobre la principal. */
  shipping_address_id?: number;
  shipping_address?: CheckoutShippingAddress;
  guest_customer?: GuestCheckoutCustomer;
  coupon_code?: string;
  contact_consent?: boolean;
  smart_ads_consent?: boolean;
}

export interface WhatsappCheckoutResponse extends CheckoutResponse {
  item_count?: number;
  customer?: {
    first_name: string;
    last_name: string;
    phone: string | null;
    address: {
      address_line1: string;
      address_line2: string | null;
      city: string;
      state_province: string | null;
    } | null;
  } | null;
}

export interface DeliveryOption {
  method_id: number;
  method_name: string;
  delivery_type: 'pickup' | 'home_delivery' | 'other';
  /**
   * True si algún método activo de este tipo cobra por distancia y por eso
   * necesita el punto del comprador. False = tarifa fija: se cotiza con la
   * dirección escrita, sin geocodificar ni pedir el mapa.
   */
  requires_location?: boolean;
}

/** Alcance de direcciones de la tienda (cobertura de municipio único). */
export interface AddressScope {
  single_municipality: {
    country_code: string;
    state_province: string;
    city: string;
  } | null;
  postal_code_relevant: boolean;
}

/** QUI-1406: whether an amount can be paid with Addi, and why not. */
export interface AddiAvailability {
  available: boolean;
  message: string | null;
  min_amount: number | null;
  max_amount: number | null;
}

export interface AddiOrderStatus {
  status: 'waiting' | 'approved' | 'closed';
  message: string | null;
  checkout_url: string | null;
  /** Addi did approve it, but the order is closed: approved late, or cancelled by the store. */
  late?: boolean;
  /** The store opened that order again: only the money Addi still has is told. */
  reopened?: boolean;
}

/** A guest's order is found by its public token. */
export interface AddiOrderReference {
  orderId?: number | null;
  publicOrderToken?: string | null;
}

export interface WompiWidgetConfig {
  public_key: string;
  currency: string;
  amount_in_cents: number;
  reference: string;
  signature_integrity: string;
  redirect_url: string;
  acceptance_token: string;
  accept_personal_auth: string;
  customer_email: string;
}

export interface ConfirmWompiPaymentResponse {
  state: string;
  orderState: string;
  transactionId: string | null;
  alreadyConfirmed: boolean;
  message?: string;
}

export interface CheckoutEligibility {
  invoicing_enabled: boolean;
}

/**
 * Paso 9 (roku-shop-checkout-tarifa-detalle-orden) — lectura firmada del
 * comprobante guest. Clon de la respuesta admin: URL TTL 5 min + content-type
 * del HEAD (el visor distingue PDF/imagen con él).
 */
export interface GuestPaymentReceiptUrl {
  url: string;
  expires_at: string;
  content_type: string | null;
}

/**
 * Paso 9 — resultado de la subida tardía del comprobante desde la vista
 * guest. La página refresca `has_receipt` con esto sin refetch.
 */
export interface GuestReceiptUploadResult {
  payment_id: number;
  has_receipt: boolean;
  receipt_content_type: string | null;
  receipt_uploaded_at: string;
}

@Injectable({
  providedIn: 'root',
})
export class CheckoutService {
  /**
   * Vexi público F2: the last order this browser placed through `checkout()`
   * (read-only). Vexi uses it to hand the visitor off to the store's real
   * WhatsApp asking about that order. Request and response are unchanged.
   */
  private readonly last_placed_order = signal<CheckoutResponse | null>(null);
  readonly lastPlacedOrder = this.last_placed_order.asReadonly();

  private api_url = `${environment.apiUrl}/ecommerce/checkout`;
  private eligibility$: Observable<CheckoutEligibility> | null = null;

  constructor(
    private http: HttpClient,
    private domain_service: TenantFacade,
  ) {}

  /** `loyaltyCard`: el enlace que prueba de quién es el premio que se usa, sin entrar con la cuenta. */
  private rewardHeaders(loyaltyCard?: string | null): HttpHeaders {
    const headers = this.getHeaders();
    return loyaltyCard ? headers.set('X-Loyalty-Card', loyaltyCard) : headers;
  }

  private getHeaders(): HttpHeaders {
    const domainConfig = this.domain_service.getCurrentDomainConfig();
    const storeId = domainConfig?.store_id;
    return new HttpHeaders({
      'x-store-id': storeId?.toString() || '',
    });
  }

  /**
   * CP-tienda-checkout-whatsapp (C.2): tipos de entrega que la tienda expone,
   * para el paso 0 del checkout. Sin precios ni zonas (eso sigue en
   * `POST /shipping/calculate` vía `CartService.getShippingEstimates`).
   */
  getDeliveryOptions(): Observable<{
    success: boolean;
    data: DeliveryOption[];
  }> {
    return this.http.get<{ success: boolean; data: DeliveryOption[] }>(
      `${this.api_url}/delivery-options`,
      { headers: this.getHeaders() },
    );
  }

  /**
   * Alcance de direcciones de entrega a domicilio: si la tienda envía a un
   * único municipio, el checkout lo precarga y oculta los campos. Público.
   * Cualquier error ⇒ `null` (el formulario queda como siempre).
   */
  getAddressScope(): Observable<AddressScope | null> {
    return this.http
      .get<{ success: boolean; data: AddressScope }>(
        `${this.api_url}/address-scope`,
        { headers: this.getHeaders() },
      )
      .pipe(
        map((response) => (response?.success ? (response.data ?? null) : null)),
        catchError(() => of(null)),
      );
  }

  /**
   * Flag por tienda `ecommerce.checkout.require_payment_receipt` leído del
   * domain config actual (mismo canal que `whatsapp_checkout` /
   * `require_registration` en el cart: `customConfig.ecommerce.checkout`).
   * Se lee con `=== true`: ausente ⇒ `false` (comprobante opcional).
   *
   * NOTA: `EcommerceConfig.checkout` aún no declara la clave, por eso el
   * cast estructural. La integración serial lo tipará en
   * `domain-config.interface.ts` y este accessor seguirá compilando.
   */
  getRequirePaymentReceipt(): boolean {
    const checkout = this.domain_service.getCurrentDomainConfig()
      ?.customConfig?.ecommerce?.checkout as
      | EcommerceCheckoutSettings
      | undefined;
    return checkout?.require_payment_receipt === true;
  }

  /**
   * El soporte obligatorio aplica solo a transferencia (`bank_transfer`).
   * Datáfono (`voucher`) se paga al recibir o recoger: no pide soporte aunque
   * el flag de la tienda esté activo.
   */
  requiresPaymentReceiptFor(methodType: string | null | undefined): boolean {
    return methodType === 'bank_transfer' && this.getRequirePaymentReceipt();
  }

  getPaymentMethods(
    shippingType?: string,
  ): Observable<{ success: boolean; data: PaymentMethod[] }> {
    let params: { [key: string]: string } = {};
    if (shippingType) {
      params['shipping_type'] = shippingType;
    }
    return this.http.get<{ success: boolean; data: PaymentMethod[] }>(
      `${this.api_url}/payment-methods`,
      { headers: this.getHeaders(), params },
    );
  }

  /**
   * Devuelve las cuentas bancarias activas configuradas para un método
   * `bank_transfer` / `voucher` del storefront. El endpoint usa
   * `@OptionalAuth()` y resuelve el tenant a partir del header `x-store-id`
   * que ya inyecta `getHeaders()` desde el `TenantFacade`.
   *
   * Devuelve `[]` cuando el tenant no tiene cuentas activas para ese método
   * Y la API devolvió un 2xx con cuerpo JSON válido. Si la respuesta NO es
   * JSON (típico cuando un vhost sirviendo la SPA contesta con el
   * `index.html` y status 200), lanza error ruidosamente — antes el bug era
   * tragar cualquier fallo como `[]` y el comprador terminaba con la lista
   * vacía sin error visible.
   */
  getBankAccountsForMethod(
    methodId: number,
  ): Observable<BankAccountOption[]> {
    return this.http
      .get<{ success: boolean; data: BankAccountOption[] }>(
        `${this.api_url}/payment-methods/${methodId}/bank-accounts`,
        { headers: this.getHeaders(), observe: 'response' },
      )
      .pipe(
        map((resp) => {
          const contentType = (resp.headers.get('Content-Type') ?? '').toLowerCase();
          if (!contentType.includes('application/json')) {
            throw new Error(
              `API devolvió Content-Type=${contentType || '(vacío)'} en lugar de JSON — probablemente el vhost sirvió el SPA en vez de la API`,
            );
          }
          const body = resp.body;
          if (
            !body ||
            body.success !== true ||
            !Array.isArray(body.data)
          ) {
            throw new Error(
              `API devolvió cuerpo JSON malformado: ${JSON.stringify(body).slice(0, 120)}`,
            );
          }
          return body.data;
        }),
      );
  }

  /**
   * Vista previa del descuento de un cupón (QUI-883). Solo lectura: el
   * backend corre la misma validación que el confirm. `items` salen del
   * carrito (los precios los resuelve el servidor, nunca el cliente).
   */
  previewCouponDiscount(body: {
    coupon_code: string;
    items: Array<{ product_id: number; product_variant_id?: number; quantity: number }>;
  }, loyaltyCard?: string | null): Observable<{
    success: boolean;
    data: {
      valid: boolean;
      coupon_id: number | null;
      code: string;
      discount_amount: number;
      subtotal: number;
      reason?: string;
    };
  }> {
    return this.http.post<{
      success: boolean;
      data: {
        valid: boolean;
        coupon_id: number | null;
        code: string;
        discount_amount: number;
        subtotal: number;
        reason?: string;
      };
    }>(`${this.api_url}/coupon-preview`, body, { headers: this.rewardHeaders(loyaltyCard) });
  }

  checkout(
    request: CheckoutRequest,
    file?: File | null,
    // A.4 CP-facturacion-fixes: per-attempt key; the backend replays the first
    // response on retry instead of creating a second order.
    idempotencyKey?: string | null,
    loyaltyCard?: string | null,
  ): Observable<{ success: boolean; data: CheckoutResponse }> {
    const formData = new FormData();
    formData.append('data', JSON.stringify(request));
    if (file) {
      formData.append('file', file);
    }
    // NOTE: do not set Content-Type manually — the browser sets the
    // multipart boundary automatically.
    let headers = this.rewardHeaders(loyaltyCard);
    if (idempotencyKey) {
      headers = headers.set('Idempotency-Key', idempotencyKey);
    }
    return this.http
      .post<{ success: boolean; data: CheckoutResponse }>(
        this.api_url,
        formData,
        { headers },
      )
      .pipe(
        tap((response) => {
          if (response?.success && response.data)
            this.last_placed_order.set(response.data);
        }),
      );
  }

  addiAvailability(amount: number): Observable<{ success: boolean; data: AddiAvailability }> {
    return this.http.get<{ success: boolean; data: AddiAvailability }>(
      `${this.api_url}/addi/availability`,
      { headers: this.getHeaders(), params: { amount } },
    );
  }

  /** Opens the Addi request of an order; asking again returns the same one. */
  startAddi(
    order: AddiOrderReference,
    customer: AddiCustomer,
    redirectUrl: string,
  ): Observable<{ success: boolean; data: { checkout_url: string; expires_at: string } }> {
    return this.http.post<{ success: boolean; data: { checkout_url: string; expires_at: string } }>(
      `${this.api_url}/addi/start`,
      { ...this.addiOrder(order), redirect_url: redirectUrl, customer },
      { headers: this.getHeaders() },
    );
  }

  addiStatus(order: AddiOrderReference): Observable<{ success: boolean; data: AddiOrderStatus | null }> {
    return this.http.get<{ success: boolean; data: AddiOrderStatus | null }>(
      `${this.api_url}/addi/status`,
      { headers: this.getHeaders(), params: this.addiOrder(order) },
    );
  }

  /** «Pagar de otra forma»: closes the order that waits for Addi. */
  abandonAddi(order: AddiOrderReference): Observable<{ success: boolean; data: AddiOrderStatus | null }> {
    return this.http.post<{ success: boolean; data: AddiOrderStatus | null }>(
      `${this.api_url}/addi/abandon`,
      this.addiOrder(order),
      { headers: this.getHeaders() },
    );
  }

  private addiOrder({ orderId, publicOrderToken }: AddiOrderReference): {
    order_id?: number;
    public_order_token?: string;
  } {
    return {
      ...(orderId ? { order_id: orderId } : {}),
      ...(publicOrderToken ? { public_order_token: publicOrderToken } : {}),
    };
  }

  prepareWompiPayment(
    orderId: number,
    amount: number,
    customerEmail?: string,
    redirectUrl?: string,
    publicOrderToken?: string | null,
  ): Observable<{ success: boolean; data: WompiWidgetConfig }> {
    return this.http.post<{ success: boolean; data: WompiWidgetConfig }>(
      `${this.api_url}/prepare-wompi`,
      {
        order_id: orderId,
        amount,
        customer_email: customerEmail || '',
        redirect_url: redirectUrl || `${window.location.origin}/account/orders`,
        public_order_token: publicOrderToken || undefined,
      },
      { headers: this.getHeaders() },
    );
  }

  /**
   * Force-confirm a Wompi payment by polling the gateway. Called from the
   * Wompi widget callback so the user sees the right order state on return
   * instead of waiting for the webhook to land. Failure here MUST NOT block
   * the navigation flow — the webhook is the canonical fallback.
   */
  confirmWompiPayment(
    orderId: number,
    publicOrderToken?: string | null,
  ): Observable<{ success: boolean; data: ConfirmWompiPaymentResponse }> {
    return this.http.post<{
      success: boolean;
      data: ConfirmWompiPaymentResponse;
    }>(
      `${this.api_url}/confirm-wompi-payment/${orderId}`,
      { public_order_token: publicOrderToken || undefined },
      { headers: this.getHeaders() },
    );
  }

  /**
   * Pedido directo por WhatsApp: crea la orden (canal `whatsapp`) con el
   * endpoint `POST /whatsapp` y el comprador sigue la conversación en el chat
   * de la tienda. Lo usan el botón de WhatsApp del carrito/su barra y
   * «Continuar por WhatsApp» del checkout.
   */
  whatsappCheckout(
    request: WhatsappCheckoutRequest,
    loyaltyCard?: string | null,
  ): Observable<{ success: boolean; data: WhatsappCheckoutResponse }> {
    return this.http.post<{ success: boolean; data: WhatsappCheckoutResponse }>(
      `${this.api_url}/whatsapp`,
      request,
      { headers: this.rewardHeaders(loyaltyCard) },
    );
  }

  getGuestOrderSummary(
    token: string,
  ): Observable<{ success: boolean; data: any }> {
    return this.http.get<{ success: boolean; data: any }>(
      `${environment.apiUrl}/ecommerce/invoice-data/${token}/order-summary`,
      { headers: this.getHeaders() },
    );
  }

  /**
   * Paso 9 (roku-shop-checkout-tarifa-detalle-orden) — URL firmada TTL 5 min
   * al comprobante de un pago guest. 404 ciego si el token no vincula al
   * pago (el token viaja en path, nunca en query).
   */
  getGuestPaymentReceiptUrl(
    token: string,
    paymentId: number,
  ): Observable<{ success: boolean; data: GuestPaymentReceiptUrl }> {
    return this.http.get<{ success: boolean; data: GuestPaymentReceiptUrl }>(
      `${environment.apiUrl}/ecommerce/invoice-data/${token}/payments/${paymentId}/receipt-url`,
      { headers: this.getHeaders() },
    );
  }

  /**
   * Paso 9 — subida tardía del comprobante desde la vista guest. Mismo
   * contrato que el checkout: `multipart/form-data` con clave `file`
   * (sin Content-Type manual: el navegador pone el boundary).
   */
  uploadGuestPaymentReceipt(
    token: string,
    paymentId: number,
    file: File,
  ): Observable<{
    success: boolean;
    data: GuestReceiptUploadResult;
    message?: string;
  }> {
    const formData = new FormData();
    formData.append('file', file);
    return this.http.post<{
      success: boolean;
      data: GuestReceiptUploadResult;
      message?: string;
    }>(
      `${environment.apiUrl}/ecommerce/invoice-data/${token}/payments/${paymentId}/receipt`,
      formData,
      { headers: this.getHeaders() },
    );
  }

  getInvoicingEligibility(): Observable<CheckoutEligibility> {
    if (!this.eligibility$) {
      this.eligibility$ = this.http
        .get<{ success: boolean; data: CheckoutEligibility }>(
          `${this.api_url}/eligibility`,
          { headers: this.getHeaders() },
        )
        .pipe(
          map((r) => r.data),
          shareReplay({ bufferSize: 1, refCount: false }),
        );
    }
    return this.eligibility$;
  }
}
