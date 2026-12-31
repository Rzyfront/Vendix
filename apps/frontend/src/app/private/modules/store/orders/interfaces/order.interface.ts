import type { OrderReview } from '../../customers/reviews/models/review.model';
import type { InsufficientStockItem } from '../../../../../core/utils/parse-api-error';
import type { WithholdingLine } from '../../withholding-tax/interfaces/withholding.interface';

// Order channel types
export type OrderChannel = 'pos' | 'ecommerce' | 'agent' | 'whatsapp' | 'marketplace';

// Delivery type - aligned with Prisma enum
export type DeliveryType = 'pickup' | 'home_delivery' | 'direct_delivery' | 'dine_in' | 'other';

// Shipping entities - Aligned with backend shipping models
export interface ShippingMethod {
  id: number;
  name: string;
  type: string;
  provider_name?: string;
  min_days?: number;
  max_days?: number;
  logo_url?: string;
}

export interface ShippingZone {
  id: number;
  name: string;
  display_name?: string;
}

export interface ShippingRate {
  id: number;
  name?: string;
  type: string;
  base_cost: number;
  shipping_zone?: ShippingZone;
}

/** Read-only policy computed by the backend; never infer it from state alone. */
export interface OrderCancellationPolicy {
  can_cancel: boolean;
  can_cancel_payment: boolean;
  reason_code:
    | 'ORD_CANCEL_STOCK_COMMITTED_001'
    | 'ORD_CANCEL_PAYMENT_REVERSAL_REQUIRED_001'
    | 'ORD_CANCEL_OPEN_TABLE_001'
    | 'ORD_EMPTIED_REFUND_PENDING_001'
    | 'ORD_EMPTIED_DISPATCH_PENDING_001'
    | 'ORD_RESERVATION_LOCKED_001'
    | null;
}

/**
 * QUI-578 — last state change made through the manual (forced) lane, typed by
 * the backend from the order's audit trail. `forced` is true only when the
 * change skipped the state machine.
 */
export interface OrderForcedTransition {
  from: string;
  to: string;
  forced: boolean;
  reason: string | null;
  user_id: number | null;
  user_name: string | null;
  at: string | null;
}

// Core entities - Aligned with backend models
/**
 * Titular de la orden (fila `users`) tal como lo proyecta el backend.
 * `legal_name`/`document_*`/`person_type` viajan cuando el backend los
 * proyecta en `findAll`/`findOne` (paso 3 del plan); son opcionales para no
 * romper lectores del contrato anterior. Precedencia de pintado, en detalle
 * y listado: `customer_alias` > `legal_name` > `first_name+last_name` >
 * "Consumidor Final".
 */
export interface OrderCustomer {
  id: number;
  first_name: string;
  last_name: string;
  email: string;
  phone?: string;
  avatar_url?: string;
  legal_name?: string | null;
  document_type?: string | null;
  document_number?: string | null;
  verification_digit?: string | null;
  person_type?: 'NATURAL' | 'JURIDICA' | string | null;
}

/** Impuesto persistido de una línea o agrupado por tipo en la orden. */
export interface OrderBreakdownTax {
  name: string;
  rate: number | null;
  tax_type: string | null;
  amount: number;
}

/**
 * Desglose de la línea leído de lo persistido (`findOne`): base sin
 * impuesto, descuento de línea, impuesto por tasa y total con impuesto
 * (= base − descuento + impuesto).
 */
export interface OrderLineBreakdown {
  base: number;
  discount: number;
  taxes: OrderBreakdownTax[];
  tax_total: number;
  total: number;
  /** Total con impuesto antes del descuento de la línea (precio tachado). */
  total_before_discount?: number;
}

/** Totales de la orden desde las líneas vivas; `grand_total` es el persistido. */
export interface OrderTotalsBreakdown {
  subtotal_base: number;
  discount: number;
  taxes: OrderBreakdownTax[];
  tax_total: number;
  shipping: number;
  tip: number;
  grand_total: number;
  reconciles: boolean;
}

/** QUI-1063 — fila del libro de anticipos de la reserva, ya rotulada. */
export interface LodgingOrderDeposit {
  id: number;
  kind: 'received' | 'applied' | 'retained' | string;
  status: string;
  amount: string | number;
  method: string | null;
  /** «Efectivo», «Link Wompi», «Aplicado a la cuenta», «Retenido por penalidad»… */
  method_label: string;
  /** «Pendiente de pago» / «Cancelado»; null cuando está completado. */
  status_label: string | null;
  created_at: string | null;
}

/**
 * QUI-1063 — resumen del anticipo de la reserva junto al total de la orden.
 * Strings decimales de 2 dec. Solo lectura: el anticipo sigue siendo anticipo
 * de cliente (2805); no cambia `total_paid` ni el estado de pago.
 */
export interface LodgingDepositSummary {
  received: string;
  applied: string;
  retained: string;
  /** Aún retenido para la reserva: recibido − aplicado − retenido. */
  available: string;
  /** max(0, total − pagado − disponible): lo aplicado ya está en `total_paid`. */
  pending_balance: string;
}

export interface Order {
  /** Desglose sin impuesto / descuento / impuesto por tipo (aditivo). */
  totals_breakdown?: OrderTotalsBreakdown | null;
  id: number;
  customer_id: number;
  // Carril B - B1: alias de venta para consumidor final. Persiste en
  // orders.customer_alias (schema.prisma:1445, XOR con customer_id).
  // El operador lo ve en lugar del nombre del cliente y conserva la
  // marca "CF" al lado para no perder que sigue siendo consumidor final.
  customer_alias?: string | null;
  /** Contact typed by a guest at checkout; the customer profile is never overwritten with it. */
  contact_name?: string | null;
  contact_phone?: string | null;
  contact_email?: string | null;
  /** Document typed by a guest at checkout: contact data only, never used to invoice. */
  contact_document_type?: string | null;
  contact_document_number?: string | null;
  /** Created by the storefront checkout without a session: always invoiced to Consumidor Final. */
  is_guest_checkout?: boolean;
  store_id: number;
  order_number: string;
  state: OrderState;
  cancellation_policy?: OrderCancellationPolicy;
  /** QUI-1311 — solo en el listado y sin productos activos: lo que devolverá la cancelación. */
  retained_money?: number;
  /** Solo en el listado: lo que cancelar le pedirá devolver a Wompi. */
  wompi_money?: number;
  /** Igual, para lo pagado con Addi. */
  addi_money?: number;
  /** QUI-578 — detail only; null when the order was never forced. */
  forced_transition?: OrderForcedTransition | null;
  /** T13 (QUI-995) — derived production state of the sale. */
  production_status?: OrderProductionStatus;
  /** T13 — suggested disposition when cancelling with finished production; null = no question. */
  production_cancel_suggestion?: ProductionDisposition | null;
  /**
   * S23 — scheduled order whose schedule still accepts "Enviar a cocina":
   * the schedule id and how many dishes are still pending for the kitchen.
   * Null when the order is not scheduled or can no longer be sent.
   */
  scheduled_kitchen?: { schedule_id: number; pending_item_count: number } | null;
  /**
   * Programación 1:1 de la orden (pedido programado). Null o ausente si la
   * orden no está programada. Alimenta el aviso «Programado para …».
   */
  scheduled_fulfillment?: OrderScheduledFulfillment | null;
  /** QUI-1012: a closed (`finished`) counter sale never delivered that can still be scheduled. */
  closed_sale_schedulable?: boolean;
  /**
   * order-truth-and-invoice-tz plan (Objetivos 3/11/12) — verdad única de
   * botones de orden. `orders.service.ts` `findOne` la arma con
   * `buildOrderAvailableActions` (predicados puros de
   * `order-action-policy.util.ts`). La web YA NO decide visibilidad propia:
   * solo mapea `code` → label/icon/orden presentacional y pinta
   * `enabled:false` como deshabilitado con `reason` como tooltip. Ausente
   * (respuesta vieja) = no pintar botones, nunca un fallback local.
   */
  available_actions?: OrderAvailableAction[];
  /** QUI-1460 — fila del listado: el servidor dice si admite «Enviar». */
  can_send?: boolean;
  /** Cuánto de la orden ya salió en remisiones. */
  dispatch_fulfillment?: 'none' | 'partial' | 'full';
  /**
   * QUI-1278 — líneas con entrega por KDS (productos que no se preparan) que
   * aún no llegan a su estación. «Enviar a cocina» también las envía.
   */
  kds_delivery_pending_item_ids?: number[];
  /**
   * QUI-1507 — cocina física e híbrida: productos que no se preparan y van en la comanda.
   * Se envían con «Enviar a cocina», pero la orden no espera por ellos.
   */
  kitchen_paper_pending_item_ids?: number[];
  /** QUI-1507 — comandas ya enviadas con esos productos, para reimprimirlas. */
  kitchen_paper_ticket_ids?: number[];
  /** Financial accounts share this physical order; they are not child orders. */
  active_financial_split_id?: number | null;
  channel?: OrderChannel;
  // A.3 CP-facturacion-fixes: alerta fiscal fijada por el auto-envío del webhook.
  // null = sin alerta conocida. Viaja en el detalle (include fila completa).
  fiscal_alert_code?: string | null;
  delivery_type?: DeliveryType;
  shipping_method_id?: number;
  shipping_rate_id?: number;
  shipping_method?: ShippingMethod;
  shipping_rate?: ShippingRate;
  subtotal_amount: number;
  tax_amount: number;
  shipping_cost: number;
  /**
   * Copia congelada del impuesto del envío al vender (opcional por tarifa).
   * Siempre INCLUIDO en `shipping_cost`: base = shipping_cost - shipping_tax_amount.
   * `tax_amount` de la orden NO lo suma (sí la factura, FAU06).
   */
  shipping_tax_rate_id?: number | null;
  shipping_tax_name?: string | null;
  shipping_tax_type?: string | null;
  shipping_tax_rate?: number | string | null;
  shipping_tax_amount?: number | string;
  discount_amount: number;
  grand_total: number;
  /** List-only amount after completed refunds; original grand_total stays immutable. */
  net_total?: number;
  completed_refund_amount?: number;
  is_partially_refunded?: boolean;
  /**
   * QUI-1314 — lo que falta por cobrar (0 si está paga o anulada). Lo calcula
   * el backend con la misma regla del filtro «Sin pagar».
   */
  pending_balance?: number;
  /** Detalle: lo que una ruta condonó por no entregado (`grand_total` no baja). */
  written_off_amount?: number;
  /** Detalle: era un borrador y no se cobró como venta del POS (que ya habría sacado su tiquete de despacho). */
  charged_from_draft?: boolean;
  /** Presentation-only badge derived from state + completed refund coverage. */
  list_state?: OrderState | 'partially_refunded';
  /**
   * D.4 CP-pos-order-flows-remediation — propina persistida en `orders`
   * (`tip_amount`, `tip_type`, `tip_value`). `orders.service.ts:findOne`
   * devuelve la fila sin `select`, así que YA viajan por el cable; esto
   * solo declara lo que llega (precedente: `delivered_at`). El preview
   * del modal "Destino del plato" re-deriva la porcentual sobre la base
   * viva con el mismo redondeo del backend.
   */
  tip_amount?: number | string | null;
  tip_type?: string | null;
  tip_value?: number | string | null;
  currency: string;
  payment_form?: string;
  credit_type?: 'free' | 'installments' | null;
  interest_rate?: number;
  interest_type?: 'simple' | 'compound' | null;
  total_paid?: number;
  remaining_balance?: number;
  total_with_interest?: number;
  order_installments?: OrderInstallment[];
  /** Cuándo nacieron las cuotas; solo lo trae la impresión masiva, que no envía el plan. */
  credit_since?: string | null;
  billing_address_id?: number;
  shipping_address_id?: number;
  internal_notes?: string;
  /**
   * Staff-only note (optional, set at creation only).
   * Never exposed to the customer.
   */
  notes?: string;
  // CP-POS-SVC-PERF-001 / C.5 — service bookings attached to this order.
  bookings?: OrderBooking[];
  created_at: string;
  updated_at: string;
  completed_at?: string;
  stores?: {
    id: number;
    name: string;
    store_code: string;
  };
  order_items?: OrderItem[];
  addresses_orders_billing_address_idToaddresses?: Address;
  addresses_orders_shipping_address_idToaddresses?: Address;
  /** Dirección capturada al vender (JSON); la remisión la acepta. */
  shipping_address_snapshot?: Record<string, unknown> | null;
  /** Reembolsos de la orden (detalle e impresión masiva), para el tiquete. */
  refunds?: {
    state: string;
    amount: number | string;
    /** Pago que devolvió (null si se repartió entre varios). */
    payment_id?: number | null;
    refund_method?: string | null;
    withholding_reversed?: number | string | null;
    /** QUI-1398 — intereses devueltos y conservados, aparte de `amount`. */
    interest_refund?: number | string | null;
    interest_kept_owed?: number | string | null;
    interest_kept_paid?: number | string | null;
    notes?: string | null;
    subtotal_refund?: number | string | null;
    tax_refund?: number | string | null;
    shipping_refund?: number | string | null;
    order_effect?: string | null;
    /** QUI-1397 — parte de la devolución que quedó como descuento: ya salió del total. */
    order_discount_amount?: number | string | null;
    /** Cuándo quedó como descuento. */
    order_effect_at?: string | null;
    refund_items?: {
      refund_amount: number | string | null;
      order_items?: { cancelled_at?: string | null } | null;
    }[];
  }[];
  payments?: Payment[];
  /** QUI-1311 — orden vaciada con dinero: la que siguió y la anterior. */
  continues_in?: { id: number; order_number: string } | null;
  continues_from?: { id: number; order_number: string } | null;
  /** QUI-1284 — quién vendió la orden (null si no se registró). */
  seller?: OrderPerson | null;
  /** QUI-1341 — crédito sin productos: ese vendedor ya no está activo y no pasa a la venta nueva. */
  seller_inactive?: boolean;
  /** QUI-1284 — quién registró la orden. */
  registered_by?: OrderPerson | null;
  /**
   * QUI-1284 — abonos recibidos desde Cartera (sin fila en `payments`), cada uno
   * con quién lo cobró. Solo los trae el detalle.
   */
  receivable_collections?: ReceivableCollection[];
  /**
   * QUI-576 / M1 — retenciones SUFRIDAS (el cliente agente retenedor las
   * practicó sobre el cobro). Informativas: se declaran ante la DIAN, no son
   * saldo por cobrar. Solo las trae el detalle (`GET /store/orders/:id`).
   */
  withholding_calculations?: Array<{
    id: number;
    withholding_type?: 'retefuente' | 'reteiva' | 'reteica' | null;
    withholding_amount: number | string;
  }>;
  /**
   * QUI-1063 — presente solo cuando la orden nació de una reserva de hotel:
   * dice a qué reserva pertenece y los anticipos recibidos, para poder
   * seguirlos desde Órdenes antes del check-in.
   */
  lodging_folio?: {
    id: number;
    status: string;
    reservation_id: number;
    reservation: {
      reservation_number: string;
      status: string;
      arrival_date: string;
      departure_date: string;
      total_amount: string | number;
      /** Solo el dinero RECIBIDO (`kind: 'received'`), etiquetas en español. */
      deposits: LodgingOrderDeposit[];
      /**
       * Débitos del mismo anticipo: aplicado a la cuenta en el check-in
       * (`applied`) o retenido por penalidad (`retained`). Nunca suman como
       * anticipo recibido.
       */
      deposit_movements?: LodgingOrderDeposit[];
      deposit_summary?: LodgingDepositSummary;
    };
  } | null;
  // Reseña de experiencia de compra (null si el cliente aún no calificó).
  order_review?: OrderReview | null;
  users?: OrderCustomer;
  // Persisted discount snapshots — read-only from backend, never recalculated.
  coupon_id?: number | null;
  coupon_code?: string | null;
  coupon?: {
    id: number;
    code: string;
    name?: string | null;
    discount_type?: string;
    discount_value?: number | string;
  } | null;
  order_promotions?: OrderPromotionSnapshot[];
  coupon_uses?: CouponUseSnapshot[];
  /**
   * La última factura de la orden, EN CUALQUIER ESTADO — newest first, `take:
   * 1`. Optional: sólo los endpoints que devuelven el detalle la incluyen.
   *
   * Antes venía pre-filtrada por el backend a `dian_status: 'accepted'`, así
   * que la sola presencia de una fila significaba «aceptada». Dejó de ser así
   * (`orders.service.ts`, método `findOne`): la orden es dueña de la relación
   * con su factura y tiene que poder identificarla también rechazada,
   * pendiente o en contingencia — que es justo cuando el operador más
   * necesita entrar a verla. `OrderTicketService.toTicketData` y el detalle de
   * orden derivan «aceptada» ellos mismos leyendo `dian_status`, cada uno para
   * su propia pregunta (el tiquete: ¿puedo decir «validada por la DIAN»?; el
   * detalle: ¿qué chips de estado fiscal pinto?).
   */
  invoices?: OrderInvoiceSnapshot[];
  /**
   * Facturas de las cuentas de una división financiera (sin canceladas ni
   * anuladas). `invoices` trae SOLO las de la orden.
   */
  account_invoices?: OrderAccountInvoice[];
  /**
   * Release-854 follow-up: `sales_invoice` vigente de la orden, calculada
   * por el backend con el mismo filtro que la guarda de `update()`
   * (`orders.service.ts`, lectura única de facturas de `findOne`). `null` = sin
   * factura de venta vigente. Aditivo: `invoices[0]` sigue mostrando la
   * última factura de cualquier tipo para la tarjeta.
   */
  // `fully_reversed`: factura aceptada revertida por completo con notas crédito
  // ACEPTADAS; libera cambio de titular y re-facturación (no el bloqueo de ítems).
  active_sales_invoice?: {
    id: number;
    status: string;
    fully_reversed?: boolean;
  } | null;
  /** QUI-1311 — solo en el detalle de una orden sin ítems activos: facturas
   * y el valor que les falta por acreditar. `in_progress`: la DIAN aún no responde. */
  uncredited_invoices?: {
    id: number;
    invoice_number: string | null;
    amount: number;
    in_progress: boolean;
  }[];
  /** Table session if order was placed at a restaurant table */
  table_sessions?: OrderTableSession[];
  /** QUI-1169 r2: station session the order belongs to (scalar of the order row). */
  service_session_id?: number | null;
  /** Atención de estación (listado la trae con id de sesión + nombre de estación) */
  service_session?: {
    id: number;
    station?: { id: number; name: string } | null;
  } | null;
  /** Nombre plano de la estación, precomputado en el listado (espejo de mesa) */
  estacion?: string | null;
}

/**
 * Espejo de `fiscal_transmission_status_enum` (schema.prisma, modelo
 * `invoices`).
 */
export type OrderInvoiceTransmissionStatus =
  | 'draft'
  | 'queued'
  | 'signing'
  | 'signed'
  | 'submitted'
  | 'accepted'
  | 'rejected'
  | 'error'
  | 'retrying'
  | 'cancelled'
  | 'contingency';

/** Espejo de `dian_document_status_enum` (schema.prisma, modelo `invoices`). */
export type OrderInvoiceDianStatus =
  | 'pending'
  | 'accepted'
  | 'rejected'
  | 'error'
  | 'not_applicable';

/**
 * Espejo de `document_send_status_enum` (schema.prisma, modelo `invoices`).
 */
export type OrderInvoiceSendStatus =
  | 'pending'
  | 'sending'
  | 'sent_ok'
  | 'sent_error'
  | 'not_applicable';

/** Espejo de `invoice_status_enum` (schema.prisma, modelo `invoices`). */
export type OrderInvoiceStatus =
  | 'draft'
  | 'validated'
  | 'sent'
  | 'accepted'
  | 'rejected'
  | 'cancelled'
  | 'voided';

/**
 * Espejo de `invoice_type_enum` (schema.prisma, modelo `invoices`). Nueve
 * valores, no cinco: el módulo de facturación declara su propio `InvoiceType`
 * con sólo cinco porque hoy ningún flujo suyo emite documento equivalente ni
 * nota de ajuste de documento equivalente. Una orden sí puede tener cualquiera
 * de los nueve, así que este alias no se importa de allá.
 */
export type OrderInvoiceType =
  | 'sales_invoice'
  | 'purchase_invoice'
  | 'credit_note'
  | 'debit_note'
  | 'export_invoice'
  | 'support_document'
  | 'support_adjustment_note'
  | 'pos_equivalent_document'
  | 'equivalent_adjustment_note';

/**
 * Proyección de factura que trae el detalle de la orden.
 *
 * DOS consultas la llenan, y no proyectan lo mismo:
 * `OrdersService.findOne` manda las nueve columnas sin `where` — QUI-604 la
 * filtraba a `dian_status: 'accepted'`; dejó de hacerlo (ver comentario de
 * `invoices?` arriba)—, y `OrdersBulkService.bulkPrint` manda tres
 * (`invoice_number`, `cufe`, `dian_status`) y conserva su `where`. De ahí que
 * abajo sólo dos campos sean requeridos.
 *
 * Antes esta interfaz sólo declaraba `invoice_number` + `cufe`: sin `id` la
 * orden no podía abrir el modal de detalle de factura, y sin `invoice_type` /
 * `dian_status` / `transmission_status` / `send_status` la tarjeta no podía
 * reutilizar `fiscalStatusCells()` del módulo de facturación — esa función
 * pinta un chip por columna presente y omite las que faltan, así que con la
 * proyección vieja pintaba una tarjeta desnuda y, peor, sobre una factura
 * electrónica real le decía al operador «no es electrónica»
 * (`fiscalStatusCells` cae a esa lectura cuando `invoice_type` no viaja).
 */
export interface OrderInvoiceSnapshot {
  /**
   * REQUERIDOS: los dos campos que proyectan LAS DOS consultas que llenan
   * `invoices` — `OrdersService.findOne` y `OrdersBulkService.bulkPrint`.
   *
   * `dian_status` viaja también en la de bulk, donde es redundante (su `where`
   * ya lo fija a `accepted`), precisamente para poder declararlo requerido:
   * mientras faltaba, el tiquete tenía que tratar su ausencia como «aceptada»
   * y afirmaba validación DIAN por omisión.
   */
  invoice_number: string;
  dian_status: OrderInvoiceDianStatus;
  /** Opcional en el tipo porque lo es en el dato: `bulkPrint` no lo proyecta. */
  cufe?: string | null;
  /**
   * OPCIONALES: sólo los proyecta `findOne` (el detalle de una orden). El
   * `bulkPrint` no los manda porque su tiquete no los usa y multiplicarlos por
   * 300 órdenes es payload muerto. Declararlos requeridos sería mentirle al
   * tipo: quien los lea desde el camino de impresión masiva tiene que aceptar
   * `undefined`.
   */
  id?: number;
  invoice_type?: OrderInvoiceType;
  status?: OrderInvoiceStatus;
  transmission_status?: OrderInvoiceTransmissionStatus;
  send_status?: OrderInvoiceSendStatus;
  issue_date?: string;
  /**
   * Venta a crédito: `payment_form === '2'` y `due_date` (fecha DIAN de
   * vencimiento). Opcionales: sólo los proyecta `findOne` cuando el backend
   * los incluye; sin ellos la UI cae a `order.payment_form`.
   */
  payment_form?: string | null;
  due_date?: string | null;
}

export interface OrderAccountInvoice {
  id: number;
  invoice_number: string | null;
  status: string;
  dian_status: string | null;
  grand_total: string;
  financial_account_id: number;
  account_label: string | null;
  customer_name: string | null;
}

export interface OrderTableSession {
  id: number;
  table_id: number;
  guest_count?: number | null;
  opened_at?: string;
  closed_at?: string | null;
  table?: {
    id: number;
    name: string;
    zone?: string | null;
    capacity?: number | null;
    status?: string;
  };
  opener?: {
    id: number;
    first_name?: string | null;
    last_name?: string | null;
  } | null;
}

export interface OrderPromotionSnapshot {
  id: number;
  promotion_id: number;
  customer_id?: number | null;
  discount_amount: number | string;
  created_at?: string | null;
  promotions?: {
    id: number;
    name: string;
    code?: string | null;
    type?: 'percentage' | 'fixed_amount' | string | null;
    scope?: 'order' | 'product' | 'category' | string | null;
    value?: number | string | null;
  } | null;
}

export interface CouponUseSnapshot {
  id: number;
  coupon_id: number;
  customer_id?: number | null;
  discount_applied: number | string;
  used_at?: string | null;
  coupon?: {
    id: number;
    code: string;
    name?: string | null;
    discount_type?: string | null;
    discount_value?: number | string | null;
  } | null;
}

/** QUI-999 — where an order line goes; NULL/absent = line created before it. */
export type OrderItemFulfillmentDestination = 'kds' | 'production' | 'stock';

/** T13 (QUI-995) — production order linked to a `production` line. */
export interface OrderItemProductionOrder {
  id: number;
  order_number: string | null;
  /** draft | in_progress | completed | cancelled */
  status: string;
}

/** T13 — derived in read: `completed` = every linked production order is completed. */
export type OrderProductionStatus = 'none' | 'pending' | 'in_progress' | 'completed';

/** T13 — what to do with finished production when the sale is cancelled. */
export type ProductionDisposition = 'release' | 'waste';

export interface OrderItem {
  id: number;
  order_id: number;
  product_id: number;
  product_variant_id?: number;
  product_name: string;
  variant_sku?: string;
  variant_attributes?: string;
  variant_image_url?: string | null;
  /** Nota libre del ítem (máx. 200). La escriben POS/ecommerce. */
  notes?: string | null;
  /** Se empaca para llevar. */
  is_takeaway?: boolean;
  /** Adiciones vendidas en la línea; su valor ya está en el precio. */
  order_item_options?: Array<{
    option_name: string;
    note?: string | null;
    /** QUI-1333 — `per_line` no admite cancelar solo parte de las unidades. */
    scope?: string | null;
  }> | null;
  quantity: number;
  unit_price: number;
  total_price: number;
  /**
   * Precio final con impuesto por línea (contrato feat/global-final-prices:
   * final = agregado sumado, incluido = bruto). Opcional hasta que el backend
   * lo publique; las vistas usan `??` fallback a unit/total_price.
   */
  final_unit_price?: number | null;
  final_total_price?: number | null;
  /** Desglose persistido de la línea (aditivo; cocina no lo recibe). */
  line_breakdown?: OrderLineBreakdown | null;
  /**
   * Nombre de la promoción que produjo el `discount_amount` de la línea
   * (aditivo; cocina no lo recibe). Solo llega en líneas con descuento.
   */
  promotion_label?: string | null;
  tax_rate?: number;
  tax_amount_item?: number;
  /**
   * D.4 — desglose de impuesto PERSISTIDO por línea. `findOne` lo incluye
   * (`order_item_taxes: true`): cada fila YA es el total de impuesto de
   * esa línea. Es la única fuente válida para el preview (F-082 prohíbe
   * sumar `tax_amount_item`, que mezcla convenciones por unidad/línea).
   */
  order_item_taxes?: Array<{ tax_amount?: number | string | null } | null> | null;
  applied_price_tier_id?: number | null;
  applied_price_tier_name_snapshot?: string | null;
  stock_units_consumed?: number | null;
  /** Precio editado a mano en el POS: la tarifa del cliente no lo pisa. */
  is_price_overridden?: boolean | null;
  /**
   * QUI-1357 — precio cambiado a mano (aditivo; cocina no lo recibe). Interno:
   * no se imprime ni se muestra al cliente. `null` en un dato = no se guardó.
   */
  price_override?: {
    reason: string | null;
    previous_price: number | null;
    changed_by: string | null;
  } | null;
  /** Producto por peso (Decimal llega como string). */
  weight?: number | string | null;
  weight_unit?: string | null;
  /**
   * QUI-978 — unidad de venta elegida al cobrar ("g", "lb") y la cantidad en
   * ella (Decimal llega como string). Ver `formatOrderLineQuantity`.
   */
  sale_unit_code_snapshot?: string | null;
  sale_quantity_snapshot?: number | string | null;
  /** QUI-1096 — unidad del precio al vender ("kg" en "$25.000/kg"). */
  price_unit_code_snapshot?: string | null;
  /** A cuántas unidades de `quantity` corresponde `unit_price` (1000 g = 1 kg). */
  price_unit_quantity?: number | null;
  item_type?: string;
  created_at: string;
  updated_at: string;
  products?: Product;
  product_variants?: ProductVariant;
  /**
   * Plan KDS fire-flows: persisted on the backend at order creation.
   * - `inventory_consumed_at_fire`: `true` once the item has been
   *   fired to the kitchen (kitchen_ticket row exists) OR is
   *   recipe-less and still routed through the fire core. False on
   *   creation. The detail page uses this to know if a line is
   *   eligible for the manual selective fire.
   * - `skip_kds`: cashier's "usar stock" intent. `true` means the
   *   line will never be fired (stock consumed at payment). Hidden
   *   from the manual fire button.
   */
  inventory_consumed_at_fire?: boolean;
  /** Stock committed by the delivery seam (distinct from kitchen consumption). */
  inventory_committed?: boolean;
  skip_kds?: boolean;
  /** QUI-999 — destination of the line (KDS, Production or stock). */
  fulfillment_destination?: OrderItemFulfillmentDestination | null;
  /** T13 — production order of a `production` line; null when not created yet. */
  production_order?: OrderItemProductionOrder | null;
  /** Live recipe state for `production` lines (`ok | missing | inactive`). */
  production_recipe_state?: 'ok' | 'missing' | 'inactive' | null;
  /**
   * Restaurant Suite — Fase K Gap 2: KDS state for this order_item.
   * Populated by GET /store/orders/:id when the item has been fired
   * to the kitchen. Empty array for retail-only items. The detail
   * page picks the most recent non-terminal (or newest terminal)
   * ticket-item to render the "Cocina: <estado>" badge.
   */
  kitchen_ticket_items?: Array<{
    id: number;
    /** QUI-1278 — producto que no se prepara: «Por entregar» / «Entregado». */
    is_delivery_only?: boolean;
    status: 'pending' | 'in_preparation' | 'ready' | 'delivered' | 'cancelled' | 'expired';
    kitchen_ticket_id: number;
    kitchen_ticket?: {
      id: number;
      status: 'pending' | 'in_preparation' | 'ready' | 'delivered' | 'cancelled' | 'expired';
      daily_number?: number | null;
      fired_at?: string | Date | null;
      /** QUI-1366 — estación (KDS) del ticket: «Barra». */
      kds?: { name: string } | null;
    };
  }>;
  /**
   * QUI-T9p6 — entrega a nivel de ítem (NO del KDS: ese vive en
   * `kitchen_ticket_items[].status='delivered'`). Diferente y ortogonal:
   * la entrega es un hecho de SERVICIO (la comida llegó al cliente), no
   * de cocina. Se estampa al ejecutar
   * PATCH /api/store/orders/:orderId/flow/items/:itemId/deliver.
   *
   * `null` (o ausente) = no entregado. Una fecha = entregado.
   * `orders.service.ts:710 findOne` usa `include` sin `select`, así que
   * Prisma devuelve todas las columnas escalares de `order_items`
   * (`schema.prisma:1427-1428`) — el campo YA viaja por el cable.
   * Esta declaración es declarar lo que ya llega.
   */
  delivered_at?: string | null;
  delivered_by_user_id?: number | null;
  /**
   * Paso 2 del plan PLAN-order-detail-cancel-item — soft-cancel de ítem
   * a nivel de orden (PATCH /store/orders/:id/flow/items/:itemId/cancel).
   * `cancelled_at` no nulo = cancelado (visible, excluido del total).
   * `cancellation_reason` es el motivo obligatorio (3-500 chars) que la
   * fila muestra como merma. `orders.service.ts:findOne` usa `include`
   * sin `select`, así que los 3 campos YA viajan por el cable — esta
   * declaración es declarar lo que ya llega (igual que `delivered_at`).
   */
  cancelled_at?: string | null;
  cancellation_reason?: string | null;
  cancellation_type?: string | null;
  /**
   * CP-REFUND-FLOW-REDESIGN paso 3 — caché reconciliable de cobertura por
   * línea (la verdad es la agregación de `refund_items`). `orders.service.ts`
   * `findOne` usa `include` sin `select`, así que ambas columnas YA viajan
   * por el cable — esta declaración es declarar lo que ya llega (igual que
   * `delivered_at`). Nulables: `null` = sin reembolsos registrados.
   */
  refunded_qty?: number | null;
  refunded_amount?: number | string | null;
  /**
   * order-truth-and-invoice-tz plan — verdad única de botones por ítem.
   * `computeItemActions` (backend) SIEMPRE devuelve los 4 codes
   * (`deliver`/`cancel`/`reverse_delivered`/`resend`) para cada ítem; la web
   * los lee vía `isItemActionEnabled` en lugar de sus propios predicados.
   */
  available_actions?: OrderItemAvailableAction[];
}

export interface Address {
  id: number;
  address_line1: string;
  address_line2?: string;
  city: string;
  state_province: string;
  postal_code: string;
  country_code: string;
  /**
   * Código DANE del municipio (5 dígitos). Se persiste en
   * `addresses.municipality_code` y el emisor de factura electrónica lo lee
   * para llenar `cac:Address/cac:CountrySubentity/cbc:CityName` con el nombre
   * canónico del catálogo Divipola — sin él, el documento afirma geografía
   * falsa y la DIAN rechaza por incoherencia (FAJ32 / FAK32).
   */
  municipality_code?: string | null;
  phone_number?: string;
  /** Coordenadas (Decimal llega como string). */
  latitude?: number | string | null;
  longitude?: number | string | null;
}

export interface Product {
  id: number;
  name: string;
  description?: string;
  sku: string;
  price: number;
  product_type?: 'physical' | 'prepared' | 'service' | string;
  /** Peso por unidad (Decimal llega como string). */
  weight?: number | string | null;
  /** Escala vigente del precio, para líneas que no la guardaron. */
  price_unit_quantity?: number | null;
  final_price: number;
  image_url?: string;
  /**
   * Ref 2026-06-25, plan wizard remisión order-first.
   * Si true, el item requiere asignación de seriales antes de confirmar
   * la remisión (gate backend SERIAL_REQUIRED_001). El frontend lo lee
   * del GET /store/orders/:id (findOne incluye products).
   */
  requires_serial_numbers?: boolean;
  /** Multi-tarifa activa: sin ella la tarifa del cliente no cambia el precio. */
  has_multiple_price_tiers?: boolean;
  /** Tarifas habilitadas en el producto (`GET /store/orders/:id`). */
  product_price_tier_assignments?: Array<{ price_tier_id: number }>;
  /**
   * QUI-978 — UoM de stock (`GET /store/orders/:id` la incluye). El detalle la
   * usa de fallback para líneas sin snapshot (`formatOrderLineQuantity`). Sin
   * declararla, `Product` no comparte props con la fuente del util y tsc
   * rechaza la llamada (TS2345, weak type).
   */
  stock_uom?: { code?: string | null } | null;
}

export interface ProductVariant {
  id: number;
  sku: string;
  price: number;
  attributes?: string;
}

/** QUI-1284 — persona de la tienda con el nombre que muestra la pantalla. */
export interface OrderPerson {
  user_id: number | null;
  name: string;
}

/** QUI-1284 — quién recibió un pago; null = pago aún no recibido. */
export interface PaymentCollector {
  kind: 'user' | 'online' | 'unrecorded';
  user_id: number | null;
  name: string | null;
}

/** QUI-1284 — abono de Cartera de la orden; siempre lo recibió una persona. */
export interface ReceivableCollection {
  id: number;
  /** Igual que `Payment.amount`: lo que recibió quien registró el abono. */
  amount: number;
  payment_date: string;
  payment_method: string | null;
  collector: PaymentCollector;
  /** QUI-1360 — se abonó con saldo a favor del cliente: nadie recibió dinero. */
  from_customer_credit?: boolean;
}

export interface Payment {
  id: number;
  /** QUI-1284 — quién cobró este pago. */
  collector?: PaymentCollector | null;
  order_id: number;
  customer_id?: number;
  /** Lo recaudado (neto). */
  amount: number;
  /**
   * QUI-576 — retención que el cliente agente retenedor practicó sobre este
   * cobro (Decimal serializado). Lo que el pago SALDÓ de la orden es
   * `amount + withheld_amount`; ver `order-settlement.util.ts`.
   */
  withheld_amount?: number | string | null;
  currency: string;
  state: PaymentStatus;
  receipt_s3_key?: string | null;
  receipt_uploaded_at?: string | null;
  /** QUI-1351 — quién subió el comprobante vigente («Cliente» si fue el comensal). */
  receipt_uploaded_by?: string | null;
  transaction_id?: string;
  gateway_response?: {
    change?: number;
    payment_reference?: string;
    /** QUI-1287 — tramo en línea de un abono a crédito. */
    credit_payment_leg?: boolean;
    /** QUI-1359 — cuándo avisó Wompi que anuló este pago. */
    void_noticed_at?: string;
    /** QUI-1406 — solicitud a Addi; `review`: aprobó otro valor. */
    addi?: { review?: boolean; message?: string | null };
    /** QUI-1406 — Addi aprobó algo ya cerrado: qué se hizo con ese dinero. */
    late_return?: { status: string; message?: string; at?: string; answered_by_user_id?: number };
    metadata?: {
      register_id?: string;
      is_pos_payment?: boolean;
      seller_user_id?: string;
      payment_method?: string;
      amount_received?: number;
      reference?: string;
      is_credit_payment?: boolean;
      /** QUI-1488 — caja ya lo confirmó; falta que llegue al banco. */
      awaiting_bank?: boolean;
      bank_rejected_at?: string | null;
    };
    /** QUI-1519 — lo avisó un mesero o el cliente; caja aún no lo registra. */
    reported_payment?: { source: 'staff' | 'diner'; by_name?: string | null; at: string };
  };
  gateway_reference?: string | null;
  /** Cuándo se recibió el dinero. */
  paid_at?: string | null;
  created_at: string;
  updated_at: string;
  /** Cuenta de la división financiera a la que pertenece el pago. */
  financial_account_id?: number | null;
  financial_account_label?: string | null;
  store_payment_method_id?: number;
  /**
   * Payment-method relation. This — not `gateway_response.metadata` — is where
   * the printed method name comes from: nothing writes
   * `metadata.payment_method`, so `OrderTicketService.toTicketData` reads this
   * cascade (`display_name` → `system_payment_method.display_name`) instead.
   *
   * Included by the order detail endpoint and by `POST /store/orders/bulk/print`.
   */
  store_payment_method?: {
    id: number;
    /**
     * The store's own alias for the method (`store_payment_methods.display_name`
     * is a nullable VarChar(100)). Absent/blank means "use the catalogue name".
     */
    display_name?: string | null;
    system_payment_method?: {
      type: string;
      /** Catalogue slug (`system_payment_methods.name`, unique, NOT NULL). */
      name?: string;
      /** Catalogue label ("Efectivo", "Tarjeta"…), NOT NULL in the DB. */
      display_name: string;
      /**
       * Structural discriminator of how the money is captured, mirrored from
       * `system_payment_methods.processing_mode` (backend findOne includes the
       * full system_payment_method). Drives whether a pending payment is a real
       * ONLINE capture awaiting confirmation (ecommerce) or a contra-entrega
       * (ON_DELIVERY) that collects at delivery — the latter must NOT show the
       * "dispatch without confirming payment" warning.
       */
      processing_mode?: 'DIRECT' | 'ONLINE' | 'ON_DELIVERY';
    };
  };
  /** QUI-728 (E.1) — id de `bank_accounts` al que entró la transferencia. */
  bank_account_id?: number | null;
  /**
   * QUI-728 (E.2) — cuenta de destino ya resuelta por el detalle de orden.
   *
   * Proyección MÍNIMA a propósito (`orders.service.ts` findOne): id, nombre,
   * banco y número. NUNCA saldos ni cuenta contable — esta pantalla solo
   * identifica la cuenta, no la concilia. Es `undefined` en todo pago que no
   * sea transferencia, y también en las transferencias anteriores al fix del
   * `bank_account_id` que se perdía en el POS: esas quedan en "Pagos sin
   * asignar" hasta que alguien las asigne a mano.
   */
  bank_account?: {
    id: number;
    name: string;
    bank_name: string;
    account_number: string;
  } | null;
  users?: OrderCustomer;
}

export interface OrderInstallment {
  id: number;
  order_id: number;
  installment_number: number;
  amount: number;
  capital_amount: number;
  interest_amount: number;
  due_date: string;
  // QUI-979 — `cancelled` existe en `order_installment_state_enum` (la
  // anulación de la orden cancela sus cuotas); la unión lo omitía.
  state: 'pending' | 'paid' | 'partial' | 'overdue' | 'forgiven' | 'cancelled';
  amount_paid: number;
  remaining_balance: number;
  paid_at?: string;
  notes?: string;
  created_at: string;
  updated_at: string;
}

// Types and enums - Aligned with backend enums
export type OrderState =
  | 'draft'
  | 'created'
  | 'pending_payment'
  | 'processing'
  | 'shipped'
  | 'delivered'
  | 'cancelled'
  | 'refunded'
  | 'finished'
  // Bug 7: estado intermedio para órdenes con envío a domicilio + platos.
  | 'pending_delivery';

/** QUI-1406 — cómo quedó una compra tardía: Addi la canceló, o se la pagó a la tienda. */
export type AddiLateAnswer = 'returned' | 'paid';

export type PaymentStatus =
  | 'pending'
  | 'succeeded'
  | 'failed'
  | 'authorized'
  | 'captured'
  | 'refunded'
  | 'partially_refunded'
  | 'cancelled';

export type OrderInvoiceFilter = 'none' | 'invoiced' | 'rejected';

/** QUI-1412 — filtros de la edición masiva; espejo de `OrderQueryDto`. */
export interface OrderBulkFilterQuery {
  delivery_type?: string[];
  payment_method_ids?: number[];
  /** Quien vendió o cobró. */
  staff_ids?: number[];
  table_ids?: number[];
  table_zones?: string[];
  /** Nombre o SKU de un producto que contiene. */
  product?: string;
  category_ids?: number[];
  min_total?: number;
  max_total?: number;
  route_ids?: number[];
  shipping_zone_ids?: number[];
  credit_balance?: boolean;
  customer_segment_ids?: number[];
  customer_tag_ids?: number[];
}

/** QUI-1412 — todas las órdenes de un filtro; `orders` va vacío si pasan de `max`. */
export interface OrderFilterSelection {
  total: number;
  max: number;
  orders: Array<{
    id: number;
    order_number: string;
    state: OrderState;
    customer_id: number | null;
    customer_name: string | null;
    grand_total: number;
  }>;
}

// Query and response interfaces
export interface OrderQuery extends OrderBulkFilterQuery {
  // Búsqueda
  search?: string;

  // Filtros principales
  // Paso 4 del plan dashboard-sales-filters-pin-multiselect-sse: aceptan uno
  // o varios valores (el backend usa igualdad para single e `in` para array).
  status?: OrderState | OrderState[];
  channel?: OrderChannel | OrderChannel[];
  customer_id?: number;
  // Carril B - B2: filtra órdenes con table_session apuntando a esta mesa
  // (incluye sesiones cerradas porque la orden pudo migrar entre mesas).
  // Coincide con OrderQueryDto.table_id en backend (orders.service.ts).
  table_id?: number;
  store_id?: number;
  payment_status?: PaymentStatus | PaymentStatus[];
  /** Store payment method ID; matches any settled/captured leg. */
  payment_method_id?: number;
  date_range?: string;
  /** Electronic invoice state of the order (bulk module filter). */
  invoice_status?: OrderInvoiceFilter | OrderInvoiceFilter[];
  /** true = orders with a customer; false = without customer (Consumidor final). */
  has_customer?: boolean;

  // Filtros de fecha
  date_from?: string;
  date_to?: string;

  // Paginación
  page?: number;
  limit?: number;

  missing_shipping_method?: boolean;

  /**
   * "Despachable" / "Por enviar" — ref 2026-06-25.
   * Filtra órdenes pendientes de despacho: state=processing +
   * delivery_type ≠ direct_delivery (incluye home_delivery, pickup, other).
   * Single source of truth compartido con orders.service.ts findAll()
   * y stores.service.ts dispatchWhere. Usado por el botón "Por enviar"
   * de la lista y por el contador del dashboard.
   */
  dispatchable?: boolean;

  /**
   * QUI-1314 — «Sin pagar»: solo órdenes con saldo por cobrar (sin pagar o
   * pagadas en parte; nunca canceladas ni reembolsadas). Misma regla que las
   * pendientes por saldo del cierre de caja.
   */
  pending_balance?: boolean;

  // Ordenamiento
  sort?: string; // Format: 'field:direction' e.g., 'created_at:desc'
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
}

export interface PaginatedOrdersResponse {
  data: Order[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface OrderStats {
  total_orders: number;
  total_revenue: number;
  pending_orders: number;
  completed_orders: number;
  cancelled_orders: number;
  refunded_orders: number;
  average_order_value: number;
  /** % de órdenes creadas este mes vs el mismo tramo del anterior; `null` sin base. */
  orders_growth_rate?: number | null;
}

// DTOs
export interface CreateOrderDto {
  customerId: string;
  items: CreateOrderItemDto[];
  notes?: string;
  paymentMethod?: string;
}

export interface CreateOrderItemDto {
  productId: string;
  quantity: number;
  unitPrice?: number; // Opcional, usa precio del producto si no se especifica
}

export interface UpdateOrderStatusDto {
  status: OrderState;
  notes?: string;
  notifyCustomer?: boolean;
}

// UI interfaces
export interface OrderAction {
  id: string;
  label: string;
  icon?: string;
  action: () => void;
  disabled?: boolean;
  variant?: 'primary' | 'secondary' | 'danger';
}

export interface OrderFilters {
  search: string;
  status: OrderState[];
  paymentStatus: PaymentStatus[];
  dateRange: string;
  customerId?: string;
  minAmount?: number;
  maxAmount?: number;
}

export interface FilterOption {
  value: string;
  label: string;
  disabled?: boolean;
  icon?: string;
}

export interface FilterConfig {
  status: FilterOption[];
  paymentStatus: FilterOption[];
  dateRange: FilterOption[];
}

export interface OrderTableColumn {
  key: keyof Order | 'actions';
  label: string;
  sortable?: boolean;
  width?: string;
  align?: 'left' | 'center' | 'right';
  transform?: (value: any, order: Order) => string;
  badge?: {
    type?: 'status' | 'custom';
    colorKey?: string;
    colorMap?: Record<string, string>;
    size?: 'sm' | 'md' | 'lg';
  };
}

export interface TableConfig {
  columns: OrderTableColumn[];
  loading: boolean;
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface TableActions {
  refresh: () => void;
  newOrder: () => void;
  export: () => void;
}

// Order Types
export interface PurchaseOrder extends Order {
  orderType: 'purchase';
  supplier: {
    id: string;
    name: string;
    email?: string;
    phone?: string;
    address?: {
      street: string;
      city: string;
      state: string;
      zipCode: string;
      country: string;
    };
  };
  expectedDeliveryDate?: string;
  purchaseRep?: {
    id: string;
    name: string;
  };
}

export interface StockTransfer extends Order {
  orderType: 'transfer';
  fromLocation: {
    id: string;
    name: string;
    type: 'warehouse' | 'store';
  };
  toLocation: {
    id: string;
    name: string;
    type: 'warehouse' | 'store';
  };
  transferReason?: string;
  approvedBy?: {
    id: string;
    name: string;
  };
  receivedBy?: {
    id: string;
    name: string;
  };
}

// Create Request DTOs
export interface CreatePurchaseOrderRequest {
  supplierId: string;
  items: CreateOrderItemDto[];
  expectedDeliveryDate?: string;
  notes?: string;
  purchaseRepId?: string;
}

export interface CreateStockTransferRequest {
  fromLocationId: string;
  toLocationId: string;
  items: CreateOrderItemDto[];
  transferReason?: string;
  notes?: string;
}

// ── Order Flow DTOs ──────────────────────────────────────────────

export type PaymentType = 'direct' | 'online';

/**
 * Tramo de un cobro multimétodo de contado (`PaymentLegDto` del backend).
 * Claves snake_case EXACTAS: `forbidNonWhitelisted` rechaza cualquier otra.
 */
export interface OrderPaymentLeg {
  store_payment_method_id: number;
  amount: number;
  amount_received?: number;
  payment_reference?: string;
  bank_account_id?: number;
}

export interface PayOrderDto {
  store_payment_method_id: number;
  payment_type: PaymentType;
  amount_received?: number;
  amount?: number;
  installment_id?: number;
  payment_reference?: string;
  /**
   * Cobro multimétodo de contado: 2..5 tramos. Cuando llega, el backend lo
   * prefiere sobre el contrato escalar. El nombre es INMUTABLE (`payments`):
   * `forbidNonWhitelisted` convierte cualquier otro en un 400.
   */
  payments?: OrderPaymentLeg[];
  /** QUI-1287 — clave del intento: un doble clic no registra dos veces el abono. */
  idempotency_key?: string;
  /** QUI-1287 — datos del medio en línea (Nequi, PSE…) del tramo Wompi del abono. */
  wompi_payment_method?: Record<string, unknown>;
  return_url?: string;
  /** QUI-1284 — código de vendedor digitado en el POS; lo valida el servidor. */
  seller_code?: string;
  // Propina (T3). Mismos nombres que `CreatePosPaymentDto` y que el
  // `PayOrderDto` del backend: el collector es uno solo para POS, mesa y
  // detalle de orden, asi que el contrato tiene que ser identico en los tres
  // destinos. Un nombre distinto aqui no se ignora: `forbidNonWhitelisted`
  // lo convierte en un 400.
  tip_amount?: number;
  tip_type?: 'percentage' | 'fixed';
  tip_value?: number;
  tip_waiter_id?: number;
}

export interface ShipOrderDto {
  tracking_number?: string;
  carrier?: string;
  notes?: string;
}

export interface DeliverOrderDto {
  delivery_notes?: string;
  delivered_to?: string;
}

export interface CancelOrderDto {
  reason: string;
  /** QUI-1015 — anticipo retenido como «Gastos de reserva». Solo viaja si la vista previa aplica. */
  retention_amount?: number;
  /** QUI-1015 — motivo obligatorio cuando lo retenido difiere de lo sugerido. */
  retention_reason?: string;
  /** QUI-1015 — solo cuando quien tiene permiso cambia el destino de la política. */
  refund_destination?: CancellationRefundDestination;
}

/** QUI-1015 — `GET store/orders/:id/flow/cancellation-preview`. */
export interface CancellationPreview {
  applies: boolean;
  paid_amount: number;
  retainable_amount: number;
  mode: string;
  percent: number | null;
  fixed_amount: number | null;
  suggested_retention: number;
  refund_amount: number;
  can_override: boolean;
  /** A dónde va por defecto lo que no se retiene. */
  refund_destination: CancellationRefundDestination;
  /** `false` cuando la orden no tiene cliente: no puede quedar saldo a favor. */
  store_credit_available: boolean;
  store_credit_amount: number;
  /** Regla de horas de la política; `within_window=false` = se cancela con más anticipación. */
  retain_within_hours: number | null;
  within_window: boolean;
  scheduled_start: string | null;
}

export type CancellationRefundDestination = 'original_payment' | 'store_credit';

/** QUI-1015 — resultado de retener parte del anticipo al cancelar. */
export interface CancellationRetentionResult {
  amount: number;
  refund_amount: number;
  fee_order_id: number;
  fee_order_number: string | null;
  refund_destination?: CancellationRefundDestination;
  store_credit_amount?: number;
  overridden: boolean;
}

export interface ReactivateOrderDto {
  reason?: string;
}

/** Orden reactivada; trae los faltantes si la tienda permite sobreventa. */
export type ReactivateOrderResult = Order & {
  stock_warnings?: InsufficientStockItem[];
};

export interface RefundOrderDto {
  amount?: number;
  reason: string;
}

export interface PayOrderResponse {
  order: Order;
  payment: {
    transaction_id: string;
    change?: number;
    amount?: number;
  };
  /** QUI-1287 — tramo en línea del abono: no baja el saldo hasta confirmarse. */
  online_payment?: OnlineAbonoPayment;
  /** `false` si aún no entra dinero: abono solo en línea o contra entrega. */
  payment_recorded?: boolean;
  /** QUI-1488 — la venta queda pendiente hasta verificar la transferencia. */
  awaiting_transfer?: boolean;
}

export interface OnlineAbonoPayment {
  payment_id: number;
  amount: number;
  state: string;
  next_action: OnlineAbonoNextAction | null;
  message?: string;
}

export interface OnlineAbonoNextAction {
  type: string;
  url: string | null;
  qr_image: string | null;
  /** El banco todavía no entrega su página de pago. */
  preparing?: boolean;
}

/** Respuesta de «Verificar pago» y «Descartar» de un abono en línea. */
export interface OnlineAbonoStatus {
  state: string;
  message?: string;
  next_action?: OnlineAbonoNextAction | null;
  /** Dinero que Wompi recibió y no cupo en el saldo. */
  unapplied_amount?: number;
}

/** QUI-1360 — sobrante «Por conciliar» de un pago en línea y las ventas que el cliente debe. */
export interface CreditSurplusOptions {
  payment_id: number;
  pending_amount: number;
  receivables: Array<{
    accounts_receivable_id: number;
    order_id: number;
    order_number: string | null;
    balance: number;
    same_order: boolean;
  }>;
}

/** Lo que ya se hizo con una parte del sobrante (`gateway_response.surplus_resolutions`). */
export interface CreditSurplusResolution {
  kind: 'returned' | 'applied';
  amount: number;
  at: string;
  method?: 'cash' | 'bank_transfer';
  reference?: string;
  order_id?: number;
  order_number?: string | null;
}

export interface CreditSurplusResult {
  payment_id: number;
  pending_amount: number;
  resolution: CreditSurplusResolution;
}

/**
 * Body for `POST /store/orders/:id/flow/fast-track`.
 * Drives the backend OrderFlowService.fastTrackOrder to execute
 * pay (optional if already paid) -> ship -> deliver -> finish in one call.
 */
export interface FastTrackOrderDto {
  /** Leave the order dispatched and awaiting delivery confirmation when false. */
  confirm_delivery?: boolean;
  payment?: PayOrderDto;
  ship?: ShipOrderDto;
  deliver?: DeliverOrderDto;
}

export interface AssignShippingMethodDto {
  shipping_method_id: number;
  shipping_rate_id?: number | null;
  shipping_cost?: number | null;
  auto_calculate?: boolean;
}

export interface OrderFlowMetadata {
  tracking_number?: string;
  carrier?: string;
  shipping_notes?: string;
  delivery_notes?: string;
  delivered_to?: string;
  cancellation_reason?: string;
  refund_reason?: string;
  refund_amount?: number;
  /**
   * Optional structured representation of the staff-only internal note.
   * When present, the order-details page suppresses the plain-text
   * `internal_notes` block to avoid duplication. Stored as JSON
   * (e.g. an array of `{ key, value }` pairs).
   */
  internal_notes_as_json?: unknown;
}

// ── Order Detail UI Types ──────────────────────────────────────

/** Order-level entry of `Order.available_actions` (backend-authored, plan order-truth-and-invoice-tz). */
export interface OrderAvailableAction {
  code: string;
  label_key: string;
  enabled: boolean;
  reason?: string;
}

/** Item-level entry of `OrderItem.available_actions` (backend-authored, plan order-truth-and-invoice-tz). */
export interface OrderItemAvailableAction {
  code: string;
  enabled: boolean;
  reason?: string;
}

// ── Order Timeline (plan order-truth-and-invoice-tz, Step 7) ──────
//
// `GET /store/orders/:id/timeline` is a fork: an order written after the
// `order_events` table existed returns `{legacy:false, events: OrderEvent[]}`
// built ONLY from `order_events`; an order older than the change (no rows in
// `order_events`) returns `{legacy:true, events: <raw audit_logs rows>}`,
// rendered exactly as before. `events` is untyped `any[]` on the legacy arm
// on purpose — that shape is the pre-existing `audit_logs` row (with its own
// `action`/`old_values`/`new_values`/`users` fields), not `OrderEvent`.

/** Closed union mirroring the backend's `OrderEventType` (order-history.types.ts). */
export type OrderEventType =
  | 'state_changed'
  | 'payment_registered'
  | 'payment_cancelled'
  // QUI-1197 — la tienda subió o reemplazó el comprobante de un pago.
  | 'payment_receipt_uploaded'
  | 'payment_receipt_replaced'
  // QUI-1519 — se corrigió un aviso de pago antes de que caja lo registrara.
  | 'payment_report_corrected'
  | 'refund_created'
  | 'refund_resolved'
  // QUI-1397 — una devolución que dejó deuda pasó a ser descuento.
  | 'refund_discounted'
  // QUI-1402 — qué se decidió con lo devuelto y qué pasó con lo que quedó por reponer.
  | 'return_decided'
  | 'replacement_delivered'
  | 'replacement_cancelled'
  // QUI-1127 — saldo reducido sin pago (entrega parcial, solo lo entregado).
  | 'balance_adjusted'
  // Venta a crédito: el producto cancelado dejó de deberse.
  | 'credit_debt_reduced'
  | 'customer_changed'
  // QUI-1284 — vendedor corregido: payload {from_user_id, from_label, to_user_id, to_label}.
  | 'seller_changed'
  // QUI-1366 — la barra lo dejó listo para el mesero: payload {station_name, product_name}.
  | 'item_ready'
  // QUI-1458 — payload {automatic: true} si la hizo «Entregas automáticas».
  | 'item_delivered'
  // QUI-1505 — entregado desde la pantalla de cocina sin mesa abierta: payload {station_name, order_item_ids}.
  | 'kitchen_delivered'
  // QUI-1458 — no se pudo entregar solo: payload {product_name, reason}.
  | 'item_auto_delivery_failed'
  // QUI-1458 — aún no se entrega solo: payload {product_name, waits_for: confirmation|sent|payment}.
  | 'item_awaiting_confirmation'
  | 'item_cancelled'
  // QUI-1378 — qué pasó con un producto entregado y cancelado: payload {product_name, quantity, outcome, note}.
  | 'item_outcome_explained'
  | 'item_delivery_reverted'
  | 'shipping_assigned'
  // pos-envio-flujo — precio de envío puesto a mano (POS o editor): payload
  // con `calculated_cost` (servidor, null sin cotización), `manual_input`,
  // `charged_cost`, `previous_cost`, `reason`, `origin`.
  | 'shipping_price_overridden'
  | 'invoice_issued'
  | 'kitchen_fired'
  // QUI-1512 — comanda ya impresa corregida: payload {lines, order_note}.
  | 'kitchen_corrected'
  // #1512: reservas liberadas por un camino automático (vuelven con un pago tardío).
  | 'bookings_auto_released'
  // Historial de auditoría inmutable: creación (trigger de base), cambio
  // manual/forzado de estado y ediciones de campos e ítems.
  | 'order_created'
  | 'state_forced'
  | 'order_updated'
  | 'item_added'
  | 'item_removed'
  | 'item_updated'
  // QUI-1357 — precio de un ítem cambiado a mano: `amount` = precio cobrado;
  // payload {product_name, previous_price, charged_price, reason, origin}.
  | 'item_price_overridden'
  | 'order_scheduled'
  // QUI-1311 — la orden siguió en otra: payload {to_order_*} o {from_order_*}.
  | 'order_continued'
  // QUI-1312 — armada desde un chat: payload {conversation_id, message_ids,
  // agreed_payments} (lo acordado NO es un pago).
  | 'order_created_from_chat'
  // Orden anterior al historial inmutable: fila previa de `audit_logs`
  // proyectada por el backend (cruda en `payload.audit_log`), solo lectura.
  | 'legacy_audit'
  // QUI-1063 — pasos sintéticos de solo lectura derivados del libro de
  // anticipos de la reserva (nunca filas de `order_events`).
  | 'lodging_deposit_received'
  | 'lodging_deposit_applied'
  | 'lodging_deposit_retained';

/** Mirrors the backend's `OrderEventSource` (order-history.types.ts). */
export type OrderEventSource = 'http' | 'webhook' | 'job' | 'listener' | 'system';

/** Quién hizo el cambio (congelado en el evento). */
export type OrderEventActorType = 'user' | 'customer' | 'system';

export interface OrderEventActor {
  /** null si el usuario se borró después: el nombre sigue siendo el del evento. */
  user_id: number | null;
  /** Nombre al momento del evento (`order_events.actor_label`, inmutable). */
  name: string;
  type?: OrderEventActorType | null;
}

/** One row from `order_events`, as mapped by `OrdersService.getTimeline`. */
export interface OrderEvent {
  /** Numérico en filas reales; `lodging-deposit-<id>` en pasos sintéticos. */
  id: number | string;
  event_type: OrderEventType;
  from_state: OrderState | null;
  to_state: OrderState | null;
  actor: OrderEventActor | null;
  actor_source: OrderEventSource;
  actor_type?: OrderEventActorType | null;
  payment_id: number | null;
  order_item_id: number | null;
  amount: number | string | null;
  payload: Record<string, unknown> | null;
  created_at: string;
}

export interface LegacyOrderTimelineResponse {
  legacy: true;
  /** Raw `audit_logs` rows — unchanged legacy shape. */
  events: any[];
}

export interface EventOrderTimelineResponse {
  legacy: false;
  events: OrderEvent[];
}

export type OrderTimelineResponse =
  | LegacyOrderTimelineResponse
  | EventOrderTimelineResponse;

export interface OrderActionConfig {
  id: string;
  label: string;
  icon: string;
  variant?: 'primary' | 'secondary' | 'success' | 'danger' | 'warning' | 'info' | 'ghost';
  type?: 'button' | 'alert';
  color?: string;
  manualStateTarget?: OrderState;
  requiresConfirmation?: boolean;
  /**
   * order-truth-and-invoice-tz plan — mirrors the backend's
   * `available_actions[].enabled`/`.reason` for this button's code.
   * `undefined` = alert row (no backend code) or button rendered without a
   * disabled state. `false` renders disabled with `reason` as tooltip.
   */
  enabled?: boolean;
  reason?: string;
}

export interface OrderPaymentMethod {
  id: number;
  display_name: string;
  type: string; // 'cash' | 'card' | 'bank_transfer' | 'digital_wallet'
  icon: string;
  requiresReference: boolean;
  referenceLabel?: string;
}

// ── Refund Flow Types ──────────────────────────────────────

export type InventoryAction = 'restock' | 'write_off' | 'no_return';
export type RefundMethod = 'original_payment' | 'cash' | 'bank_transfer' | 'store_credit';
export type RefundTipMode = 'full' | 'amount' | 'none';

export interface RefundItemRequest {
  order_item_id: number;
  quantity: number;
  inventory_action: InventoryAction;
  /** QUI-1376 — de `quantity`, cuántas ya habían vuelto con la ruta. */
  route_returned_quantity?: number;
  location_id?: number;
  reason?: string;
  /**
   * Hotfix post-PR-576: la columna `refund_items.bank_account_id` ya
   * existe en DB con FK + ON DELETE SET NULL, pero ni el modal ni el
   * DTO la enviaban. Para `refund_method === 'bank_transfer'` el
   * operador debe seleccionar la cuenta destino (auditable). Si llega
   * `null` para `bank_transfer`, el backend devuelve 400.
   */
  bank_account_id?: number;
}

export interface CreateRefundRequest {
  items: RefundItemRequest[];
  include_shipping: boolean;
  /**
   * QUI-1293 / QUI-1300 — compatibilidad con clientes anteriores.
   */
  include_tip?: boolean;
  /** QUI-1300 — modo de devolución de propina: completa, valor o ninguna. */
  tip_mode?: RefundTipMode;
  /** QUI-1300 — monto en pesos enteros cuando `tip_mode === 'amount'`. */
  tip_amount?: number;
  refund_method: RefundMethod;
  reason: string;
  /** QUI-1359 — confirma devolver por otro medio aunque Wompi ya anuló un pago. */
  confirm_voided_payment?: boolean;
  /** QUI-1398 — intereses de una venta a crédito: lo que eligió la persona. */
  interest_owed?: InterestOwedAnswer;
  interest_paid?: InterestPaidAnswer;
  /** Productos de la misma devolución que salen antes, en otro reembolso. */
  refunded_before?: { order_item_id: number; quantity: number }[];
  notes?: string;
  bank_account_id?: number;
}

/** Intereses que el cliente aún debe: quitarlos o que los siga debiendo. */
export type InterestOwedAnswer = 'forgive' | 'keep';
/** Intereses que ya pagó: devolverlos o que la tienda los conserve. */
export type InterestPaidAnswer = 'refund' | 'keep';
/** Montos que vio la persona al responder. */
export interface InterestSeen {
  owed: number;
  paid: number;
}

/** QUI-1398 — intereses de lo que se devuelve; todo lo calcula el servidor. */
export interface RefundInterest extends InterestSeen {
  forgiven: number;
  kept_owed: number;
  refunded: number;
  kept_paid: number;
  /** Lo que el cliente debe de la venta antes y después de la devolución. */
  balance: number;
  balance_after: number;
  /** Todo lo que recibe: productos e intereses. */
  customer_refund: number;
}

export interface RefundItemCalculation {
  order_item_id: number;
  product_name: string;
  variant_sku?: string;
  variant_attributes?: string;
  image_url?: string;
  quantity: number;
  unit_price: number;
  gross_amount: number;
  discount_amount: number;
  net_amount: number;
  tax_amount: number;
  refund_amount: number;
  inventory_action: string;
  location_id?: number;
  reason?: string;
  /** QUI-1376 — hay que decir cuántas ya habían vuelto con la ruta. */
  route_return?: { min: number; max: number };
}

export interface RefundCalculationResult {
  items: RefundItemCalculation[];
  subtotal_refund: number;
  tax_refund: number;
  shipping_refund: number;
  /** QUI-1293 / QUI-1300 — propina que devuelve este reembolso (0 si `none`). */
  tip_refund?: number;
  /** QUI-1293 / QUI-1300 — propina máxima devolvible en este reembolso («Completa»). */
  tip_refundable?: number;
  /** QUI-1300 — propina cobrada en la orden. */
  tip_total?: number;
  /** QUI-1300 — propina ya devuelta en reembolsos previos. */
  tip_already_refunded?: number;
  /** QUI-1300 — propina pendiente por devolver de la orden. */
  tip_pending?: number;
  total_refund: number;
  is_full_refund: boolean;
  already_refunded: number;
  max_refundable: number;
  /**
   * QUI-576 (regla A) — retención sufrida (1355xx) que esta devolución
   * reversa. 0 sin retención. El backend la manda siempre; opcional por
   * respuestas cacheadas o antiguas.
   */
  withholding_reversal?: number;
  /** QUI-576 — dinero que sale: `total_refund − withholding_reversal`. */
  cash_refund?: number;
  /** QUI-576 — `withholding_reversal` por concepto (`[]` sin retención). */
  withholding_reversal_lines?: WithholdingLine[];
  /** QUI-1359 — pago por Wompi: la selección devuelve el pago completo. */
  returns_whole_payment?: boolean;
  /** QUI-1359 — por qué «Pago original» no puede devolver esta selección. */
  original_payment_block?: { code: string; message: string };
  /** QUI-1359 — Wompi ya anuló un pago de la venta: por otro medio hay que confirmarlo. */
  voided_payment?: { amount: number; code: string; message: string };
  /** QUI-1383 — lo que la nota de una entrega parcial ya bajó de la deuda. */
  debt_covered?: number;
  /** QUI-1398 — solo si lo que se devuelve trae intereses por decidir. */
  interest?: RefundInterest;
}

export interface RefundTicketResponse {
  html: string;
  copies: number;
  paper_format: string;
  geometry?: {
    paper_width_mm: number;
    printable_width_mm: number;
    content_width_mm: number;
    is_roll: boolean;
  };
}

export interface RefundRecord {
  id: number;
  order_id: number;
  amount: number;
  subtotal_refund?: number;
  tax_refund?: number;
  shipping_refund?: number;
  reason?: string;
  notes?: string;
  state: string;
  refund_method?: string;
  /** QUI-1398 — qué se decidió con los intereses de lo devuelto. */
  interest_refund?: number | string | null;
  interest_forgiven?: number | string | null;
  interest_kept_owed?: number | string | null;
  interest_kept_paid?: number | string | null;
  /** QUI-1397 — lo que eligió la persona; `null` = nadie eligió. */
  order_effect?: 'owed' | 'discount' | null;
  /** Parte que bajó el valor del pedido. */
  order_discount_amount?: number | string | null;
  /** Cuándo quedó como descuento. */
  order_effect_at?: string | null;
  order_effect_reason?: string | null;
  gateway_response?: {
    /** QUI-1287: la pasarela no devolvió el dinero; hay que devolverlo a mano. */
    manual_payout_required?: boolean;
    /** Solo se devuelve una parte del pago: la pasarela nunca podrá hacerlo. */
    gateway_cannot_return?: boolean;
    /** QUI-1360: se había abonado con saldo a favor y falta devolvérselo al cliente. */
    customer_credit?: boolean;
    /** Por qué la pasarela no devolvió, si lo dijo. */
    message?: string | null;
    /** QUI-1359: se pidió la devolución y la pasarela aún no la confirma. */
    awaiting_gateway?: boolean;
    /** QUI-1359: hasta entonces no se puede cerrar como «Fallido» ni por otro canal. */
    late_void_until?: string;
    /** QUI-1359: la pasarela devolvió el dinero, falta cerrarlo en Vendix. */
    gateway_reversed?: boolean;
    /** QUI-1359: sus productos no han vuelto al inventario. */
    stock_pending?: boolean;
  } | null;
  processed_at?: string;
  created_at: string;
  refund_items: RefundItemRecord[];
  users?: {
    id: number;
    first_name: string;
    last_name: string;
    email: string;
  };
}

export interface RefundItemRecord {
  id: number;
  order_item_id: number;
  quantity: number;
  refund_amount: number;
  tax_amount?: number;
  discount_amount?: number;
  inventory_action?: string;
  reason?: string;
  order_items?: OrderItem;
  inventory_locations?: {
    id: number;
    name: string;
    code: string;
  };
}

// ── Refund Coverage (CP-REFUND-FLOW-REDESIGN paso 7, consumido en paso 8) ──
// Espejo exacto de `RefundCoverageResult` en
// `apps/backend/src/domains/store/orders/order-flow/services/refund-coverage.service.ts`.
// Contrato: `GET /store/orders/:orderId/flow/refund/coverage`.

export interface RefundCoverageLineNote {
  credit_note_id: number;
  invoice_number: string | null;
  status: string;
  covered_qty: number;
  covered_amount: number;
}

export interface RefundCoverageLine {
  order_item_id: number;
  product_name: string | null;
  quantity: number;
  refunded_qty: number;
  refunded_amount: number;
  nc_covered_qty: number;
  nc_covered_amount: number;
  notes: RefundCoverageLineNote[];
}

export interface RefundCoverageFeNotice {
  related_invoice_id: number;
  invoice_number: string | null;
  message: string;
  suggested_refund_ids: number[];
  uncovered_order_item_ids: number[];
}

export interface RefundCoverageResult {
  order_id: number;
  lines: RefundCoverageLine[];
  totals: {
    refunded_qty: number;
    refunded_amount: number;
    nc_covered_qty: number;
    nc_covered_amount: number;
  };
  fe_notice: RefundCoverageFeNotice | null;
  /**
   * Reembolsos que aún necesitan nota crédito. Cálculo único del backend
   * (cuenta toda NC vigente de la factura, ligada o no al reembolso): lo
   * usan el banner FE→NC y la sugerencia por reembolso.
   */
  pending_nc_refund_ids: number[];
}

/** QUI-1402 — qué se hace con cada producto devuelto. Siempre lo elige la persona. */
export type ReturnDecision =
  | 'refund'
  | 'partial_refund'
  | 'store_credit'
  | 'replace'
  | 'customer_assumes';

export interface ReturnSerial {
  id: number;
  serial_number: string;
}

export interface ReturnLineOptions {
  order_item_id: number;
  /** Unidades que todavía se pueden devolver o decidir. */
  available: number;
  /** De esas, las que pueden volver a la tienda. */
  returnable: number;
  /** De esas, las que se pueden reponer o las puede asumir el cliente. */
  decidable: number;
  /** De esas, las que todavía pueden volver a la tienda. */
  held: number;
  pending_replacement: number;
  is_delivered: boolean;
  /** Existencias para reponer; `null` si no limitan o no se saben antes. */
  replaceable: number | null;
  is_serialized: boolean;
  serials_per_unit: number;
  sold_serials: ReturnSerial[];
  available_serials: ReturnSerial[];
}

/** `GET /store/orders/:orderId/flow/returns` */
export interface ReturnOptions {
  version: string;
  is_open: boolean;
  lines: ReturnLineOptions[];
}

export interface ReturnDecisionLineRequest {
  order_item_id: number;
  quantity: number;
  decision: ReturnDecision;
  inventory_action: InventoryAction;
  location_id?: number;
  route_returned_quantity?: number;
  returned_serial_ids?: number[];
  replacement_serial_ids?: number[];
  reason?: string;
  replace_later?: boolean;
}

export interface CreateReturnDecisionRequest {
  request_key: string;
  expected_version?: string;
  reason: string;
  notes?: string;
  lines: ReturnDecisionLineRequest[];
  money?: {
    refund_method?: Exclude<RefundMethod, 'store_credit'>;
    include_shipping: boolean;
    tip_mode?: RefundTipMode;
    tip_amount?: number;
    confirm_voided_payment?: boolean;
    bank_account_id?: number;
    interest_owed?: InterestOwedAnswer;
    interest_paid?: InterestPaidAnswer;
    interest_seen?: InterestSeen;
    /** Los de los productos que quedan como saldo a favor. */
    credit_interest_seen?: InterestSeen;
  };
  partial?: Omit<CreateMoneyRefundRequest, 'reason'>;
}

type ReturnPerson = { id: number; first_name: string | null; last_name: string | null };

export interface ReturnDecisionRecord {
  id: number;
  order_item_id: number;
  refund_id: number | null;
  decision: ReturnDecision;
  quantity: number;
  reason: string;
  inventory_action: InventoryAction;
  returned_serials: string | null;
  replacement_status: 'pending' | 'delivered' | 'cancelled' | null;
  replacement_serials: string | null;
  created_at: string;
  replacement_at: string | null;
  decided_by: ReturnPerson | null;
  replaced_by: ReturnPerson | null;
  /** Cómo va el dinero; `null` si no salió o no hay dinero en la decisión. */
  refunds: { state: string } | null;
  order_items: { product_name: string | null; variant_sku: string | null };
}

/** `money_error`: la devolución quedó registrada, pero el dinero no salió o no se confirma. */
export interface ReturnDecisionResult {
  is_repeated: boolean;
  money_error: string | null;
  decisions: ReturnDecisionRecord[];
  refunds: {
    id: number;
    amount: number | string;
    state: string;
    gateway_response?: { stock_pending?: boolean } | null;
  }[];
}

/** QUI-1397 — qué pasa con el pedido al devolver dinero sin que vuelva el producto. */
export type RefundOrderEffect = 'owed' | 'discount';

export interface OrderMoney {
  total: number;
  paid: number;
  balance: number;
}

export interface MoneyRefundMethod {
  value: RefundMethod;
  label: string;
  icon: string;
  available: boolean;
  reason_unavailable?: string;
}

export interface MoneyRefundPayment {
  id: number;
  label: string;
  available: number;
  /** «Pago original» solo devuelve el pago completo. */
  original_whole_only: boolean;
  methods: MoneyRefundMethod[];
}

/** `GET /store/orders/:orderId/flow/refund/money` */
export interface MoneyRefundOptions {
  now: OrderMoney;
  payments: MoneyRefundPayment[];
  blocked_reason: string | null;
  /** Devoluciones que dejaron deuda y se pueden dejar como descuento. */
  debts: { refund_id: number; amount: number; blocked_reason: string | null }[];
}

/** `POST /store/orders/:orderId/flow/refund/money/preview` */
export interface MoneyRefundPreview {
  now: OrderMoney;
  owed: OrderMoney;
  discount: OrderMoney;
  cash: number;
  discount_blocked_reason: string | null;
  discount_closes_order: boolean;
}

export interface CreateMoneyRefundRequest {
  amount: number;
  payment_id: number;
  refund_method: RefundMethod;
  order_effect: RefundOrderEffect;
  reason: string;
  expected_paid: number;
}

/**
 * Body for `PATCH /store/orders/:orderId/flow/refunds/:refundId/resolve`.
 * Mirrors the backend `ResolveRefundDto` exactly (FB-03 contract):
 *  - `target_state` is restricted server-side to `completed` | `failed`
 *    (other refund states are terminal and not resettable).
 *  - `resolution_notes` is non-empty after trim — kept as required here so
 *    the form's `Validators.required` matches the DTO without needing a
 *    second source of truth.
 */
export interface ResolveRefundPayload {
  target_state: 'completed' | 'failed';
  resolution_notes: string;
  payout_reference?: string;
  payout_channel?: 'cash' | 'bank_transfer' | 'store_credit' | 'gateway';
}

/**
 * * CP-POS-SVC-PERF-001 / C.5 — booking row surfaced via `findOne`. The
 * `provider.user` (or legacy `provider.employee`) chain is how Vendix resolves the
 * assigned staff member (vendix-restaurant-ops equivalent is `staff`).
 */
export interface OrderBooking {
  id: number;
  booking_number?: string;
  product_id: number;
  product_variant_id?: number;
  customer_id: number;
  /** Calendar date (YYYY-MM-DD) of the appointment. */
  date: string;
  /** Return date of a multi-day plan booking (@db.Date). */
  end_date?: string | null;
  /** Plan bookings: group size and chosen departure. */
  pax_adults?: number | null;
  pax_children?: number | null;
  departure_id?: number | null;
  /** "HH:mm" wall-clock time, store-local. */
  start_time: string;
  end_time: string;
  status: string;
  provider_id?: number | null;
  channel?: string;
  notes?: string;
  product?: { id: number; name: string };
  product_variants?: { id: number; name: string };
  provider?: {
    id: number;
    display_name?: string;
    avatar_url?: string;
    employee?: {
      id: number;
      first_name: string;
      last_name: string;
      avatar_url?: string;
    } | null;
    user_id?: number | null;
    user?: {
      id: number;
      first_name: string | null;
      last_name: string | null;
      email: string | null;
      avatar_url: string | null;
    } | null;
  } | null;
}


// ── QUI-650: edición de productos por diferencias ────────────────────────
export type ItemCancellationType = 'after_fire_waste' | 'after_fire_reused';

export interface ItemChangesDto {
  add?: Array<{
    product_id: number;
    product_variant_id?: number | null;
    quantity: number;
    notes?: string;
    is_takeaway?: boolean;
  }>;
  update?: Array<{ order_item_id: number; quantity: number }>;
  remove?: Array<{ order_item_id: number; cancellation_type?: ItemCancellationType }>;
  /** Cambia la tarifa de la línea; `null` restaura el precio regular. */
  retier?: Array<{ order_item_id: number; price_tier_id: number | null }>;
  /** QUI-1512 — nota y «Para llevar» de líneas existentes; lo ausente no se toca. */
  details?: Array<{ order_item_id: number; notes?: string | null; is_takeaway?: boolean }>;
  /** Nota general de la orden; `null` la borra. */
  order_notes?: string | null;
  reason?: string;
  expected_version?: string;
}

export interface ItemChangesTotals {
  subtotal: number;
  discount: number;
  tax: number;
  tip: number;
  shipping: number;
  grand_total: number;
}

export interface ItemChangesPreviewLine {
  /** 'existing:<order_item_id>' | 'add:<index en add[]>' */
  key: string;
  order_item_id: number | null;
  product_name: string;
  variant_label: string | null;
  /** 'reprice': línea no tocada cuyo descuento se recalcula (promoción/cupón). */
  action: 'add' | 'increase' | 'decrease' | 'remove' | 'reprice';
  quantity_before: number | null;
  quantity_after: number;
  kitchen_status:
    | 'none'
    | 'pending'
    | 'in_preparation'
    | 'ready'
    | 'delivered'
    | 'expired';
  kitchen_ticket_number: number | null;
  kitchen_effect: 'none' | 'fire' | 'cancel_ticket_item';
  stock_effect:
    | 'none'
    | 'reserve'
    | 'release'
    | 'ingredients_reused'
    | 'ingredients_wasted'
    | 'ingredients_consumed';
  requires_cancellation_type: boolean;
  blocked: boolean;
  blocked_reason: string | null;
  messages: string[];
}

export interface ItemChangesPreview {
  order_id: number;
  version: string;
  can_apply: boolean;
  lines: ItemChangesPreviewLine[];
  totals: { before: ItemChangesTotals; after: ItemChangesTotals };
  warnings: string[];
}

export interface ItemChangesApplyResult {
  /** `null` cuando el guardado hizo commit pero falló la relectura (`reload_required`). */
  order: Order | null;
  reload_required?: boolean;
  summary?: ItemChangesPreview;
  /** QUI-1311 — la orden ya tuvo dinero: los productos quedaron en esta. */
  new_order?: { id: number; order_number: string };
  /** QUI-1311 — ya continuaba en `order`: este guardado no agregó nada. */
  already_continued?: boolean;
  /** Efectos de cocina del apply (misma forma que `POST /store/kitchen-fire`). */
  kitchen?: {
    kitchen_ticket_ids?: number[];
    /** QUI-1507 — hojas de corrección de lo que bajó de cantidad y ya salió en papel. */
    correction_document_ids?: string[];
    stock_warnings?: InsufficientStockItem[];
  };
  /** Algunas respuestas lo traen a nivel raíz; se toleran ambos. */
  stock_warnings?: InsufficientStockItem[];
}

/**
 * Programación de la orden que expone `GET /store/orders/:id`
 * (`orders.service.ts` `findOne`). Fechas ISO en UTC.
 */
export interface OrderScheduledFulfillment {
  id: number;
  status: string;
  scheduled_start: string | null;
  scheduled_end: string | null;
  fulfillment_type: string | null;
}
