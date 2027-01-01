/**
 * Restaurant Suite — Phase E.
 * Source of truth for the Tables / Table Sessions / Split Order domain
 * in the frontend.
 *
 * Mirrors the Prisma models `tables` and `table_sessions` plus the DTO
 * contracts exposed by `apps/backend/src/domains/store/tables/`.
 */

export type TableStatus = 'available' | 'occupied' | 'reserved' | 'cleaning';

export interface Table {
  id: number;
  store_id: number;
  name: string;
  zone: string | null;
  capacity: number | null;
  status: TableStatus;
  pos_x: number | null;
  pos_y: number | null;
  created_at: string | Date;
  updated_at: string | Date;
  active_session?: TableSessionSummary | null;
  /**
   * Populated by GET /store/tables/floor-map. Mirrors `status` unless
   * the table has an open session, in which case it is forced to
   * 'occupied'.
   */
  effective_status?: TableStatus;
  /**
   * Reservas pendientes/confirmadas asociadas a esta mesa (Phase 5
   * alignment). Permite al operador ver y sentar al cliente desde
   * el floor map.
   */
  pending_bookings?: PendingBookingSummary[];
  /**
   * Token público opaco usado para construir la URL de carta-por-mesa
   * (`${ecommerceUrl}/?mesa=${public_token}`). Lo genera el backend al
   * crear la mesa (uuidv4) y lo backfill-ea en `GET /store/tables/:id/qr`
   * si la mesa es previa a la migración. Opcional en el listado porque
   * el frontend no lo consume directamente — el endpoint QR lo devuelve
   * embebido en `public_url`.
   */
  public_token?: string;
  /**
   * Staff user ids assigned as waiters for this table (mirrors the
   * `table_waiters` pivot populated by the backend). Populated by
   * `GET /store/tables/:id` so the form can pre-fill the multi-select
   * in edit mode. Empty array means "no waiters assigned".
   */
  waiter_user_ids?: number[];
}

/**
 * Respuesta de `GET /store/tables/:id/qr`. El backend genera un PNG
 * data URL (base64) listo para `<img [src]>` y la URL pública de la
 * carta de la mesa.
 */
/**
 * Marca que el backend adjunta al QR de la mesa.
 *
 * `logo_url` llega **ya firmada** por `S3Service.signUrl`: en la base el logo
 * vive como clave de S3 (lo que guarda la tarjeta "LOGO DE LA APP" de
 * `settings/general/negocio`), y esa clave en un `<img src>` da 404. El
 * frontend no debe volver a tocarla: se pinta tal cual.
 */
export interface TableQrBrand {
  primary_color: string | null;
  logo_url: string | null;
  store_name: string | null;
}

export interface TableQrResponse {
  public_url: string;
  qr_data_url: string;
  /** Opcional: un backend anterior al cartel de marca no la envía. */
  brand?: TableQrBrand | null;
}

export interface PendingBookingSummary {
  id: number;
  booking_number: string;
  date: string | Date;
  start_time: string;
  end_time: string;
  status: string;
  customer: {
    id: number;
    first_name: string;
    last_name: string;
    phone?: string | null;
  } | null;
  product: { id: number; name: string } | null;
}

export interface TableSessionSummary {
  id: number;
  order_id: number;
  opened_by: number | null;
  /** ADR-04: quien abrió la sesión, no la asignación estática de la mesa. */
  waiter: TableWaiter | null;
  opened_at: string | Date;
  /** Marca de cuenta saldada; la mesa permanece ocupada hasta su cierre. */
  paid_at?: string | Date | null;
  closed_at: string | Date | null;
  guest_count: number | null;
  /**
   * QUI-1316 — a quién pertenece la cuenta (alias o cliente registrado), solo
   * en `GET /store/tables/floor-map`. `null` = consumidor final.
   */
  customer_label?: string | null;
  /** QUI-1326 — cómo va la cuenta; solo en `GET /store/tables/floor-map`. */
  account?: TableAccountSummary | null;
}

export interface TableAccountMoney {
  grand_total: number;
  balance_due: number;
  payment_state: 'unpaid' | 'partial' | 'paid' | 'credit';
}

/** Cantidades en unidades, sin las líneas canceladas. */
export interface TableAccountSummary {
  item_count: number;
  to_fire_count: number;
  in_kitchen_count: number;
  to_deliver_count: number;
  /** `null` para el rol cocina, que no recibe montos. */
  money: TableAccountMoney | null;
}

export interface TableSession {
  id: number;
  store_id: number;
  table_id: number;
  order_id: number;
  opened_by: number | null;
  opened_at: string | Date;
  closed_at: string | Date | null;
  /**
   * carril D / lina — D1: instante en que la mesa fue pagada en POS
   * pero NO cerrada todavía. Fuente de verdad: `table_sessions.paid_at`
   * (migration `20260901120000_table_session_paid_at`). Distingue
   * "ocupada pagada" de "ocupada sin pagar". La mesa sigue `occupied`
   * hasta que el mesero ejecute `closeSession`.
   */
  paid_at?: string | Date | null;
  /** QUI-898 — notas informales de la mesa (texto libre, no cobra ni va a cocina). */
  informal_notes?: string | null;
  /**
   * QUI-1032 — versión de la nota informal. Se manda al guardar para que dos
   * meseros no se pisen: si cambió, el backend responde 409.
   */
  informal_notes_version?: number;
  /** QUI-1484 — al agregar: si la tienda envía a cocina lo agregado, según el servidor. */
  auto_fire_on_add?: boolean;
  guest_count: number | null;
  order?: TableSessionOrder;
  table?: {
    id: number;
    name: string;
    zone: string | null;
    status: string;
    waiter?: TableWaiter | null;
  };
}

export interface TableWaiter {
  id: number;
  first_name: string;
  last_name: string;
}

export interface TableSessionOrder {
  id: number;
  state: string;
  grand_total: number | string;
  subtotal_amount: number | string;
  tax_amount: number | string;
  discount_amount: number | string;
  /**
   * QUI-1333 r4 — promociones con monto > 0 de la orden: junto con
   * `discount_amount` deciden si se ofrece la cancelación parcial (mismo
   * criterio compartido que el backend).
   */
  order_promotions?: Array<{ discount_amount: number | string }>;
  /** QUI-1210: some payment of the order is settled (boolean, no amounts). */
  has_settled_payment?: boolean;
  /** QUI-1507: cocina física e híbrida, productos que van en la comanda sin prepararse y faltan por enviar. */
  kitchen_paper_pending_item_ids?: number[];
  /** QUI-1507: comandas ya enviadas con esos productos. */
  kitchen_paper_ticket_ids?: number[];
  /** QUI-1488: la cuenta espera que Pagos verifique su transferencia. */
  awaiting_transfer?: boolean;
  /** QUI-1519: hay pagos avisados que caja no ha registrado. Ausente para el rol cocina. */
  has_reported_payments?: boolean;
  /** QUI-1440: lo entregado se cancela, se reembolsa o no admite cambios. Ausente para cocina. */
  delivered_cancel?: 'available' | 'charged' | 'invoiced' | 'locked';
  /** QUI-1492: el código puesto en la cuenta. Ausente sin código y para el rol cocina. */
  coupon?: { code: string; is_reward: boolean } | null;
  /** QUI-1343: lo que falta por cobrar. Ausente para el rol cocina. */
  balance_due?: number;
  /** Propina ya incluida en `grand_total`. Ausente para el rol cocina. */
  tip_amount?: number | string | null;
  /**
   * Customer assigned to the order, or `null` when the table is
   * anonymous. Populated by the enriched `GET /store/table-sessions/:id`
   * contract (no "Cliente General" sentinel — true anonymous is `null`).
   */
  customer?: TableSessionCustomerRef | null;
  /**
   * carril D / lina — D1: alias de la venta cuando es anónima pero
   * etiquetada (ej. "Mesa 5", "Para llevar"). Persistido en
   * `orders.customer_alias` (schema.prisma:1445, XOR con `customer_id`).
   * Cuando existe, el frontend muestra el alias en lugar de
   * "Consumidor Final" (regla del dueño: el alias REEMPLAZA al CF,
   * no se muestra al lado).
   */
  customer_alias?: string | null;
  /**
   * QUI-653 — la orden tiene items para consumo en la mesa Y items para llevar.
   * Es DERIVADO en el backend a partir de las líneas, no una columna: así no
   * puede quedar desincronizado de ellas.
   */
  is_mixed_order?: boolean;
  order_items: TableSessionOrderItem[];
}

export interface TableSessionCustomerRef {
  id: number;
  first_name: string;
  last_name: string;
  /** QUI-1492: es la ficha compartida «Consumidor final». Ausente si no lo es. */
  is_final_consumer?: boolean;
}

export interface TableSessionOrderItem {
  id: number;
  product_id: number | null;
  /**
   * QUI-736 — snapshot del nombre de la variante en el momento de crear la
   * línea, NO el nombre vivo de `product_variants`. Si mañana renombran la
   * variante, la comanda histórica debe seguir diciendo lo que se vendió.
   * Es la misma columna que el backend manda al KDS; en la pantalla de
   * mesa faltaba declarar el campo y la línea se pintaba idéntica a la
   * del mismo producto sin variante.
   */
  product_variant_id: number | null;
  variant_label: string | null;
  product_name: string;
  /** QUI-1356 — foto firmada (variante o producto). Opcional: servidor sin actualizar. */
  image_url?: string | null;
  quantity: number;
  unit_price: number | string;
  total_price: number | string;
  /**
   * Precios finales con impuesto (contrato global-final-prices, backend en
   * paralelo). Opcionales: las vistas usan `final_* ?? <base>` para no
   * romperse si el backend aún no los devuelve.
   */
  final_unit_price?: number | string | null;
  final_total_price?: number | string | null;
  /**
   * Promo de producto aplicada a la línea: descuento de base y total de la
   * línea ya descontado con su impuesto. Solo llegan si hay descuento.
   */
  discount_amount?: number | string | null;
  discounted_total_price?: number | string | null;
  /**
   * Total de la línea con impuesto ANTES del descuento (precio tachado). Es el
   * mismo valor que muestra el detalle de la orden; `final_total_price` no
   * sirve para esto porque con impuesto incluido devuelve la base.
   */
  total_before_discount?: number | string | null;
  /**
   * Nombre de la promoción que produjo el descuento de la línea (aditivo,
   * solo no-cocina). Sin él la fila no pinta badge de promo.
   */
  promotion_label?: string | null;
  inventory_consumed_at_fire: boolean;
  /**
   * C3 — nota de preparación por línea
   */
  notes?: string | null;
  /** QUI-1277 — adiciones de la línea (el precio ya va incluido en ella). */
  order_item_options?: Array<{
    option_id: number | null;
    group_name: string;
    option_name: string;
    /** QUI-1333 — `per_line` no admite cancelar solo parte de las unidades. */
    scope?: string | null;
    note: string | null;
  }>;
  /** Línea por peso: solo se cancela entera (QUI-1333). */
  weight?: number | string | null;
  /**
   * QUI-653 — el item se empaca y el cliente se lo lleva, aunque siga
   * perteneciendo a la cuenta de esta mesa. La cabecera marca "pedido mixto"
   * cuando la orden tiene items de los dos tipos.
   */
  is_takeaway: boolean;
  /**
   * QUI-652 — HECHO DE SERVICIO: ¿el cliente lo recibió? Es independiente del
   * estado de cocina (¿se cocinó?) y aplica a TODO item, incluido el que nunca
   * pasa por cocina. `null` = no entregado todavía.
   *
   * Antes la entrega vivía solo en `kitchen_ticket_items.status`, y como el fire
   * excluye todo lo que no sea `prepared`, una cerveza en botella no tenía
   * ningún estado de entrega alcanzable.
   */
  delivered_at: string | null;
  delivered_by_user_id: number | null;
  /** QUI-1304 — hora en que la línea entró a la cuenta («Mis entregas» ordena por antigüedad). */
  created_at?: string | null;
  /**
   * carril D / lina — D2: soft cancel por línea. El ítem NO se borra:
   * queda VISIBLE marcado como cancelado pero EXCLUIDO del total
   * (filtro `cancelled_at IS NULL` en el recálculo del backend).
   * `cancelled_at` es la fuente de verdad (no hay columna `state` enum);
   * `cancellation_reason` queda persistido para auditoría y para que
   * el KDS / listado de ordenes puedan mostrarlo.
   * `cancellation_type` clasifica el destino. `delivered_*` sólo se lee
   * en registros históricos; ninguna cancelación nueva lo escribe.
   */
  cancelled_at: string | null;
  cancellation_reason: string | null;
  cancellation_type: 'before_fire' | 'after_fire_reused' | 'after_fire_waste' | 'delivered_restock' | 'delivered_waste' | null;
  /**
   * Snapshot of `products.product_type` taken at order creation by the
   * backend (see `table-sessions.service.ts:addItems`). The table
   * session UI uses this to gate the kitchen control: only items with
   * `item_type === 'prepared'` participate in the fire-to-kitchen flow.
   * Null when the backend projection is older (legacy snapshots) — the
   * UI falls back to `false` (non-dish).
   */
  item_type?: string | null;
  /** QUI-1458 — `production`: lo mueve su orden de producción y no se entrega solo. */
  fulfillment_destination?: string | null;
  /**
   * Kitchen-ticket items linked to this order item, ordered DESC by id
   * (most recent first). Empty/undefined when the item was never fired.
   * Used to derive the per-dish kitchen-state badge — see
   * `kitchenStateFor` on the session page.
   */
  kitchen_ticket_items?: KitchenTicketItemRef[];
}

/**
 * Minimal projection of a `kitchen_ticket_items` row carried in the
 * enriched table-session contract. Mirrors the backend `findOne`
 * include for `GET /store/table-sessions/:id`.
 */
export interface KitchenTicketItemRef {
  id: number;
  /** QUI-1278 — línea de un producto que no se prepara («Por entregar»). */
  is_delivery_only?: boolean;
  status: KitchenTicketItemRefStatus;
  kitchen_ticket_id: number;
  kitchen_ticket?: {
    id: number;
    status: string;
    daily_number: number | null;
    fired_at: string | Date;
    /** QUI-1304 — estación (KDS) que prepara el ticket: «Cocina», «Barra». */
    station_name?: string | null;
    /** La misma estación, como llega en la atención de una estación (QUI-1366). */
    kds?: { name: string } | null;
  };
}

export type KitchenTicketItemRefStatus =
  | 'pending'
  | 'in_preparation'
  | 'ready'
  | 'delivered'
  | 'cancelled'
  /** QUI-761 — swept at the end of the business day; terminal, not "in kitchen". */
  | 'expired';

export interface CreateTableDto {
  name: string;
  zone?: string;
  capacity?: number;
  status?: TableStatus;
  pos_x?: number;
  pos_y?: number;
  /**
   * Staff users assigned as waiters for this table. STAFF-only on the
   * backend (rejects `customer`-role users); omit/empty to clear.
   * Backend mirrors the input verbatim into `table_waiters` inside the
   * create transaction (Step 2 / commit 038b7ade3).
   */
  waiter_user_ids?: number[];
}

export type UpdateTableDto = Partial<CreateTableDto>;

/** QUI-1387 — lugar de una mesa en el plano. */
export interface TablePosition {
  id: number;
  pos_x: number;
  pos_y: number;
}

/** Upper bound of tables created in one batch (mirrors backend TABLE_BULK_MAX). */
export const TABLE_BULK_MAX = 50;

/**
 * QUI-899 — create N tables with the same configuration. The backend names
 * them `<name_prefix> <n>` continuing from the highest existing number.
 */
export interface BulkCreateTablesDto extends Omit<CreateTableDto, 'name'> {
  quantity: number;
  /** Base name ("Mesa" by default); a trailing number is ignored. */
  name_prefix?: string;
  /** First name shown in the preview; if it changed, nothing is created. */
  expected_first_name?: string;
}

/** QUI-1386 — names a batch would create (`GET /store/tables/bulk/preview`). */
export interface BulkTablesPreview {
  first_name: string;
  last_name: string;
  /** Last existing table with that base name; `null` when it starts at 1. */
  continues_after: string | null;
}

/** QUI-1386 — one zone of «Reordenar mesas» (`GET /store/tables/order`). */
export interface TableZoneOrder {
  zone: string | null;
  tables: Array<{ id: number; name: string }>;
  /** The same tables by number; the server owns the criterion. */
  by_number: number[];
}

export interface BulkCreateTablesResult {
  count: number;
  first_name: string;
  last_name: string;
  tables: Table[];
}

export interface TableQuery {
  page?: number;
  limit?: number;
  search?: string;
  status?: TableStatus;
  zone?: string;
}

export interface OpenTableSessionDto {
  table_id: number;
  guest_count?: number;
  customer_id?: number;
  /**
   * QUI-1316 — nombre breve de referencia («Señora de rojo»), máx. 40. Se guarda
   * en `orders.customer_alias` sin crear un cliente; excluyente con `customer_id`.
   */
  customer_alias?: string;
  /** QUI-1284 — código de vendedor; el servidor resuelve a quién pertenece. */
  seller_code?: string;
}

export interface AddItemsToTableSessionDto {
  items: TableSessionAddItem[];
}

export interface TableSessionAddItem {
  product_id: number;
  product_variant_id?: number;
  quantity: number;
  price_tier_id?: number;
  /**
   * QUI-653 — el plato se empaca y el cliente se lo lleva, aunque siga
   * perteneciendo a la cuenta de esta mesa. No se reinterpreta
   * `orders.delivery_type`: es order-level y cambiarlo metería la orden en los
   * flujos de remisión, donde no tiene nada que hacer.
   */
  is_takeaway?: boolean;
  /**
   * C3 (Carril B) — nota libre del mesero para el cocinero ("sin cebolla",
   * "término medio"). Viaja a `order_items.notes` y de ahi a
   * `kitchen_ticket_items.notes` cuando se dispara a cocina
   * (`kitchen-fire.service.ts:843-933`). Solo se envia si trae texto; el
   * default del backend es null.
   */
  notes?: string;
  /** QUI-1277 — adiciones elegidas; el servidor valida reglas y precio. */
  option_ids?: number[];
  option_notes?: Array<{ option_id: number; note: string }>;
}

export type SplitMode = 'equal' | 'custom';
export type SplitMoney = string;

export interface SplitAccountCustomer {
  /** Read-only display field; never send it as request data. */
  customer_name?: string | null;
  label?: string;
  customer_id?: number | null;
  customer_alias?: string | null;
}

export interface SplitRequestContext {
  source_version?: string;
  idempotency_key?: string;
  accounts?: SplitAccountCustomer[];
}

export interface SplitByItemsDto extends SplitRequestContext {
  item_groups: Array<{ order_item_ids: number[] }>;
}

export interface SplitByAmountDto extends SplitRequestContext {
  mode: SplitMode;
  n_splits: number;
  amounts?: number[];
}

export interface SplitPreviewDto extends SplitRequestContext {
  mode: SplitMode | 'items';
  n_splits?: number;
  amounts?: number[];
  item_groups?: Array<{ order_item_ids: number[] }>;
}

/** Financial IDs are NOT order IDs. Kitchen and stock remain on source_order_id. */
export interface SplitFinancialAccount {
  id: number | null;
  ordinal: number;
  role: 'paid_original' | 'payable';
  label: string;
  customer_id: number | null;
  customer_alias: string | null;
  customer_name?: string | null;
  payer: { customer_id: number | null; customer_alias: string | null };
  subtotal_amount: SplitMoney;
  discount_amount: SplitMoney;
  tax_amount: SplitMoney;
  shipping_cost: SplitMoney;
  tip_amount: SplitMoney;
  grand_total: SplitMoney;
  paid_snapshot: SplitMoney;
  total_paid: SplitMoney;
  reserved_amount: SplitMoney;
  remaining_balance: SplitMoney;
  available_to_pay: SplitMoney;
  payment_state: 'unpaid' | 'pending' | 'partial' | 'paid';
  invoice_id: number | null;
  invoice: SplitAccountInvoice | null;
  lines: SplitAccountLine[];
  payments: SplitAccountPayment[];
}

export interface SplitAccountInvoice {
  id: number;
  invoice_number: string | null;
  status: string;
  dian_status: string | null;
  grand_total: SplitMoney;
}

export interface SplitAccountLine {
  id: number;
  order_item_id: number | null;
  product_name: string;
  variant_name: string | null;
  original_quantity: number | null;
  share_ratio: string;
  subtotal: SplitMoney;
  discount: SplitMoney;
  tax: SplitMoney;
  total: SplitMoney;
}

export interface SplitAccountPayment {
  id: number;
  amount: SplitMoney;
  state: string;
  payment_method_name: string | null;
  created_at: string | null;
  paid_at?: string | null;
  can_confirm: boolean;
  next_action: SplitPaymentNextAction | unknown;
  /** QUI-1351 — comprobante de este pago. */
  has_receipt?: boolean;
  receipt_uploaded_at?: string | null;
  receipt_uploaded_by?: string | null;
}

export type SplitResultMode = 'equal' | 'custom' | 'items';

export interface SplitUndoBlocker {
  account_id: number;
  account_label: string;
  reason: 'payment_registered' | 'invoice_transmitted';
  amount: SplitMoney | null;
}

export interface SplitUndoDiscard {
  account_id: number;
  account_label: string;
  invoice_id: number;
  invoice_number: string | null;
}

export interface SplitUndo {
  allowed: boolean;
  blockers: SplitUndoBlocker[];
  invoices_to_discard: SplitUndoDiscard[];
}

export interface SplitResult {
  source_order_id: number;
  split_group_id: number | null;
  mode: SplitResultMode | null;
  undo: SplitUndo;
  source_version: string;
  currency: string;
  original_total: SplitMoney;
  preserved_paid: SplitMoney;
  pending_to_split: SplitMoney;
  accounts: SplitFinancialAccount[];
  retained_account: SplitFinancialAccount | null;
  kitchen_fire: null;
}

export interface SplitSourceItem {
  id: number;
  product_name: string;
  quantity: number;
  cancelled_at?: string | null;
  /** Opcionales: si el llamador los trae, el panel muestra el total por producto. */
  final_total_price?: string | number | null;
  total_price?: string | number | null;
  unit_price?: string | number | null;
  variant_name?: string | null;
  image_url?: string | null;
  variant_image_url?: string | null;
  products?: { image_url?: string | null } | null;
}

export interface SplitPaymentNextAction { type?: string; url?: string; message?: string; }

export interface SplitWompiPaymentMethod {
  type: string;
  token?: string;
  installments?: number;
  phone_number?: string;
  user_type?: number;
  user_legal_id_type?: string;
  user_legal_id?: string;
  financial_institution_code?: string;
  payment_description?: string;
}

export interface SplitAccountPayDto {
  store_payment_method_id: number;
  amount: number;
  idempotency_key: string;
  amount_received?: number;
  bank_account_id?: number;
  payment_reference?: string;
  wompi_payment_method?: SplitWompiPaymentMethod;
  return_url?: string;
  cancel_url?: string;
}

export interface SplitAccountPaymentResult {
  payment: {
    id: number;
    amount: string;
    state: string;
    nextAction?: SplitPaymentNextAction | null;
  };
  split: SplitResult;
  /** `false`: el pago ya estaba confirmado (otro equipo). */
  payment_confirmation_applied?: boolean;
}

/**
 * Payload for settling a table's bill through the unified POS payment
 * endpoint (`POST /store/payments/pos`) keyed by `table_session_id`.
 * `subtotal` + `total_amount` are required by the POS DTO validator even
 * though the backend re-derives the authoritative totals from the order.
 */
/**
 * Tramo de un cobro multimétodo de contado (`PaymentLegDto` del backend).
 * Claves snake_case EXACTAS: `forbidNonWhitelisted` rechaza cualquier otra.
 */
export interface TablePaymentLeg {
  store_payment_method_id: number;
  amount: number;
  amount_received?: number;
  payment_reference?: string;
  bank_account_id?: number;
}

export interface PayTableSessionDto {
  table_session_id: number;
  /** QUI-1284 — código de vendedor digitado al cobrar. */
  seller_code?: string;
  store_payment_method_id: number;
  subtotal: number;
  total_amount: number;
  /** QUI-1343 — lo que la pantalla mostraba por cobrar, sin la propina nueva. */
  expected_amount_due?: number;
  /** Cash received (only for cash methods, enables change calculation). */
  amount_received?: number;
  /** Reference for non-cash methods (transfer/card). */
  payment_reference?: string;
  /** Optional gratuity added on top of the bill (only forwarded when > 0). */
  tip_amount?: number;
  tip_type?: 'percentage' | 'fixed';
  tip_value?: number;
  tip_waiter_id?: number;
  /** QUI-728 (E.1) — cuenta bancaria elegida para transferencia. */
  bank_account_id?: number;
  /**
   * Cobro multimétodo: 2..5 tramos. Cuando llega, el backend lo prefiere
   * sobre el contrato escalar.
   */
  payments?: TablePaymentLeg[];
}

/**
 * Subset of the POS payment response we consume on the table-checkout
 * flow. The backend returns much more, but the table page only needs to
 * know the operation succeeded.
 */
export interface PayTableSessionResult {
  success?: boolean;
  message?: string;
  order?: {
    id: number;
    order_number?: string;
    status?: string;
    payment_status?: string;
    total_amount?: number;
    /** QUI-1488 — la cuenta queda pendiente hasta verificar la transferencia. */
    awaiting_transfer?: boolean;
  };
  payment?: {
    id: number;
    amount: number;
    change?: number;
    status?: string;
  };
  /** Varios medios: un elemento por tramo. */
  payments?: Array<{ id?: number; status?: string }>;
}

/**
 * Compact shape used to populate the product picker in the "Add items"
 * modal. We only need name + base_price + is_sellable for the
 * diner-style open check flow.
 */
export interface SellableProductOption {
  id: number;
  name: string;
  sku?: string | null;
  base_price?: number | string | null;
  /**
   * Precio final con impuesto (contrato global-final-prices, backend en
   * paralelo). Opcional: las vistas usan `final_price ?? base_price` para
   * no romperse si el backend aún no lo devuelve.
   */
  final_price?: number | string | null;
  is_sellable?: boolean;
  product_type?: 'physical' | 'service' | 'prepared';
  /**
   * Thumbnail URL for the product picker. Mirrors the field
   * `Product.image_url` returned by `ProductsService.getProducts` — the
   * modal casts the response to this shape and loses it at the type
   * level, so we carry it here to avoid `as any` in the template.
   */
  image_url?: string | null;
  /**
   * Destacado del catálogo. El backend ya lo devuelve en el listado
   * (`GET /store/products`); se declara aquí para leerlo sin `as any` al
   * ordenar/priorizar destacados en el picker con `featured_first`.
   */
  is_featured?: boolean;
}

/**
 * One row from `GET /store/table-sessions/:id/payments/pending`.
 *
 * Mirrors the backend projection in `TableSessionsService.listPendingPayments`
 * (Restaurant Suite — table redesign C3). Includes the method info
 * (`store_payment_method.system_payment_method`) so the mesero UI can
 * render "Efectivo $X" / "Transferencia $Y" without a follow-up
 * round-trip per row.
 *
 * `tip_amount` is OPTIONAL: the `payments` table does not carry a tip
 * column, but the C3 confirmation DTO accepts the field so the mesero
 * can echo the customer's intent during reconciliation. The UI sends
 * it back on confirm only when > 0.
 */
export interface PaymentPendingView {
  id: number;
  order_id: number;
  /** Total amount the diner paid (manual methods only). */
  amount: number | string;
  currency: string;
  /** 'pending' por confirmar; 'succeeded' / 'captured' ya recibido. */
  state: string;
  /** QUI-1488 — ya se confirmó en la mesa y falta verificarla en Pagos: sigue sin cobrarse. */
  awaiting_bank?: boolean;
  /** QUI-1488 — en Pagos marcaron que no llegó y no hay un comprobante nuevo. */
  bank_rejected?: boolean;
  /** QUI-1519 — lo avisó un mesero o el cliente; caja aún no lo registra. */
  reported?: { source: 'staff' | 'diner'; by_name: string | null } | null;
  /** QUI-1351 — comprobante del pago, con quién lo subió y cuándo. */
  has_receipt?: boolean;
  receipt_uploaded_at?: string | Date | null;
  receipt_uploaded_by?: string | null;
  created_at: string | Date;
  /** Gateway reference (e.g. cash voucher id, transfer reference). */
  transaction_id: string | null;
  method: {
    store_payment_method_id: number;
    /** Cash / bank_transfer / card — only manual methods can be confirmed. */
    type: string | null;
    /** Spanish label ("Efectivo", "Transferencia", …). */
    display_name: string | null;
  } | null;
}

/**
 * Response shape for `POST /store/table-sessions/:id/payments/:paymentId/confirm`.
 *
 * The backend returns the bare `{ state: 'succeeded', payment_id }` envelope
 * (no full payment row); we mirror it here so the mesero UI can react to the
 * confirmation without re-fetching the pending list immediately.
 *
 * QUI-1488: with «Esperar la confirmación» a transfer comes back `pending` and
 * `awaiting_transfer`: it is not collected until Pagos verifies it.
 */
export interface ConfirmTablePaymentResult {
  state: 'succeeded' | 'pending';
  payment_id: number;
  awaiting_transfer?: boolean;
  /** `false`: otro equipo ya lo había confirmado. */
  payment_confirmation_applied?: boolean;
  /** Ya estaba confirmado, y aquí falló antes sin saberse si entró: cuándo se pidió esa vez. */
  lost_since?: number;
}

/**
 * Body de `POST /store/table-sessions/transfer` ("Cambiar de mesa").
 * Traslado cuando el destino está vacío, swap atómico cuando está
 * ocupado. Los ids usan snake_case como el DTO del backend
 * (`TransferTableSessionDto`).
 */
export interface TransferTableSessionDto {
  source_table_id: number;
  target_table_id: number;
}

/** G.2: reuses the existing order and creates a new table session. */
export interface ReassignTableSessionDto {
  order_id: number;
  target_table_id: number;
}

/** Read-side evidence for hiding reassignment when financial history exists. */
export interface TableOrderReassignmentEvidence {
  id: number;
  state: string;
  total_paid: number | string;
  active_financial_split_id: number | null;
  payments: Array<{ state: string }>;
  // The orders detail endpoint currently projects only its latest invoice.
  invoices: Array<{ status: string }>;
}

/**
 * Hotfix «asignar mesa desde el detalle de la orden». Misma decisión que
 * aplica el backend (`planOrderTableAssignment`): quitar el envío y
 * recalcular el total, solo cambiar método y mesa, o bloquear.
 */
export type OrderTableAssignmentPlan =
  | {
      allowed: true;
      remove_shipping: boolean;
      clear_shipping_address: boolean;
      shipping_cost: number;
      current_grand_total: number;
      new_grand_total: number;
      new_remaining_balance: number | null;
    }
  | {
      allowed: false;
      reason: string;
      message: string;
      shipping_cost: number;
      current_grand_total: number;
    };

export interface OrderTableAssignmentPreview {
  order_id: number;
  delivery_type: string | null;
  current_table: { id: number; name: string | null } | null;
  plan: OrderTableAssignmentPlan;
}

export interface AssignOrderToTableDto {
  order_id: number;
  target_table_id: number;
  expected_shipping_cost?: number;
  /** Total mostrado en la confirmación; si cambió, el backend responde 409. */
  expected_grand_total?: number;
}

export interface AssignOrderToTableResult {
  mode: 'opened' | 'moved' | 'unchanged';
  order_id: number;
  table_session: TableSession;
  plan: Extract<OrderTableAssignmentPlan, { allowed: true }>;
}

export type TransferMode = 'transfer' | 'swap';

/**
 * Respuesta de `POST /store/table-sessions/transfer` (en `data` del
 * envelope). En traslado `target_session` es `null` y el origen queda
 * `available`; en swap ambas sesiones viven y ambas mesas siguen
 * `occupied` con la cuenta contraria.
 */
export interface TransferResult {
  mode: TransferMode;
  source_session: TableSession;
  target_session: TableSession | null;
}
