export type DispatchNoteStatus =
  | 'draft'
  | 'confirmed'
  | 'delivered'
  | 'received'
  | 'invoiced'
  | 'voided';

// ============================================================================
// Bidirectional dispatch notes — direction / subtype / reason
// (ref plan Remisiones Bidireccionales, Fase 3 frontend cimiento)
// ============================================================================

export type DispatchNoteDirection = 'outbound' | 'inbound';

export type DispatchNoteSubtype =
  | 'customer_delivery'
  | 'customer_return'
  | 'transfer_out'
  | 'transfer_in'
  | 'purchase_receipt';

export type DispatchNoteReason =
  // outbound — customer_delivery
  | 'sale'
  | 'sample'
  | 'consignment'
  | 'replacement_shipment'
  | 'loan'
  // outbound — transfer_out
  | 'transfer_to_consignee'
  // inbound — customer_return
  | 'defective'
  | 'wrong_item'
  | 'cancellation'
  | 'warranty'
  | 'overdelivery_return'
  // inbound — transfer_in
  | 'returned_from_consignee'
  // shared between transfer_out / transfer_in
  | 'replenishment'
  | 'rebalancing'
  // inbound — purchase_receipt
  | 'normal_purchase'
  | 'replacement_for_damage'
  | 'sample_received';

/**
 * Map: direction → valid subtypes. Drives the subtype selector in the
 * wizard's Type step. Kept in sync with the plan's direction→subtype table.
 */
export const DISPATCH_SUBTYPE_BY_DIRECTION: Record<
  DispatchNoteDirection,
  DispatchNoteSubtype[]
> = {
  outbound: ['customer_delivery', 'transfer_out'],
  inbound: ['customer_return', 'transfer_in', 'purchase_receipt'],
};

/**
 * Map: subtype → valid reasons. `undefined` means the subtype has no
 * reason selector (reason is nullable / optional). Drives the reason
 * selector in the wizard's Type step.
 */
export const DISPATCH_REASON_BY_SUBTYPE: Record<
  DispatchNoteSubtype,
  DispatchNoteReason[] | undefined
> = {
  customer_delivery: ['sale', 'sample', 'consignment', 'replacement_shipment', 'loan'],
  customer_return: ['defective', 'wrong_item', 'cancellation', 'warranty', 'overdelivery_return'],
  transfer_out: ['replenishment', 'rebalancing', 'transfer_to_consignee'],
  transfer_in: ['replenishment', 'rebalancing', 'returned_from_consignee'],
  purchase_receipt: ['normal_purchase', 'replacement_for_damage', 'sample_received'],
};

export interface DispatchNoteItem {
  id: number;
  dispatch_note_id: number;
  product_id: number;
  product_variant_id?: number;
  location_id?: number;
  ordered_quantity: number;
  dispatched_quantity: number;
  /** De esas, las que ya volvieron: ya no están remitidas. */
  returned_quantity?: number;
  /** Compra sin confirmar: números de serie que lleva (1 docena = 12). */
  serial_units?: number;
  unit_price?: number;
  discount_amount?: number;
  tax_amount?: number;
  total_price?: number;
  cost_price?: number;
  lot_serial?: string;
  sales_order_item_id?: number;
  created_at: string;
  product?: any;
  product_variant?: any;
  location?: any;
}

export interface DispatchNote {
  id: number;
  store_id: number;
  dispatch_number: string;
  status: DispatchNoteStatus;
  /** Bidirectional fields (ref plan Remisiones Bidireccionales). */
  direction?: DispatchNoteDirection;
  subtype?: DispatchNoteSubtype;
  reason?: DispatchNoteReason | null;
  supplier_id?: number | null;
  related_dispatch_id?: number | null;
  from_location_id?: number | null;
  to_location_id?: number | null;
  // Nullable: non-customer flows (transfer_out/in, purchase_receipt) have no
  // customer — party is a location (from/to_location_id) or supplier (supplier_id).
  customer_id: number | null;
  customer_name: string;
  customer_tax_id?: string;
  customer_address?: any;
  sales_order_id?: number;
  order_id?: number | null;
  needs_collection?: boolean;
  /**
   * Saldo contra entrega que «Cobrar y cerrar» cobraría (proyección del
   * backend, solo lectura). > 0 solo en remisiones entregadas fuera de ruta
   * con saldo pendiente.
   */
  pending_collection_amount?: number;
  /** «Por cobrar con datáfono»: pago de datáfono pendiente de la orden (0 si no aplica). */
  card_due_amount?: number;
  invoice_id?: number;
  emission_date: string;
  agreed_delivery_date?: string;
  actual_delivery_date?: string;
  dispatch_location_id?: number;
  subtotal_amount: number;
  discount_amount: number;
  tax_amount: number;
  grand_total: number;
  shipping_cost?: number | string;
  currency?: string;
  notes?: string;
  internal_notes?: string;
  void_reason?: string;
  created_by_user_id?: number;
  confirmed_by_user_id?: number;
  delivered_by_user_id?: number;
  /** Domiciliario (texto libre) capturado en la entrega rápida. Anulable. */
  courier_name?: string | null;
  voided_by_user_id?: number;
  confirmed_at?: string;
  delivered_at?: string;
  voided_at?: string;
  created_at: string;
  updated_at: string;
  dispatch_note_items?: DispatchNoteItem[];
  customer?: any;
  sales_order?: any;
  order?: {
    id: number;
    order_number?: string;
    state?: string;
    /** QUI-1023: decides if the remisión is a shipment (courier field). */
    delivery_type?: string | null;
    shipping_tax_amount?: number | string | null;
    shipping_tax_name?: string | null;
  } | null;
  invoice?: any;
  dispatch_location?: any;
  created_by_user?: any;
  confirmed_by_user?: any;
  delivered_by_user?: any;
  voided_by_user?: any;
  /**
   * Reverse relation: where the dispatch note is currently assigned. A
   * note can be on multiple historical routes (after being released and
   * reassigned), so the consumer should pick the non-released entry as the
   * "active" assignment. Each item carries the route summary so the UI can
   * render a clickable chip with `route_number` without a second query.
   */
  dispatch_route_stops?: Array<{
    id: number;
    route_id: number;
    stop_sequence: number;
    status: 'pending' | 'in_progress' | 'delivered' | 'partial' | 'released' | 'rejected';
    result?: 'delivered' | 'partial' | 'released' | 'rejected' | null;
    route?: {
      id: number;
      route_number: string;
      route_code?: string | null;
      status: string;
    } | null;
  }>;
  /**
   * QUI-1127 fase 2 — original → devolución → reposición chain of a partial
   * route delivery, and whether the return can ship a $0 replacement.
   * null when the remisión is not part of that chain.
   */
  return_replacement?: ReturnReplacementView | null;
}

export interface ReturnReplacementNoteRef {
  id: number;
  dispatch_number: string;
  status?: DispatchNoteStatus | string | null;
}

export type ReturnReplacementBlockCode =
  | 'not_from_partial_delivery'
  | 'collected_delivered_only'
  | 'return_not_active'
  | 'already_replaced'
  | 'credited'
  | 'refunded'
  | 'no_original_order';

/** Where the replacement goes (Rafael, 7-dic). Default: `original_order`. */
export type ReplacementDestination = 'original_order' | 'new_order' | 'standalone';

export interface ReturnReplacementOrderRef {
  id: number;
  order_number: string;
  state?: string | null;
}

export interface ReplacementDestinationOption {
  available: boolean;
  /** Lines at $0 (already paid) or at the normal price (regular sale). */
  free_of_charge: boolean;
  blocked_reason: ReturnReplacementBlockCode | null;
  message: string | null;
}

export interface ReturnReplacementView {
  role: 'original' | 'return' | 'replacement';
  original: ReturnReplacementNoteRef | null;
  return_note: ReturnReplacementNoteRef | null;
  replacement: ReturnReplacementNoteRef | null;
  /** Sales order the active replacement went to (annexed original or new). */
  replacement_order?: ReturnReplacementOrderRef | null;
  /** Order of the original remisión. */
  original_order?: ReturnReplacementOrderRef | null;
  /** True when at least one destination is available. */
  can_create: boolean;
  /** Units still owed per return line; absent = all of them. */
  owed_units?: number[];
  destinations?: Record<ReplacementDestination, ReplacementDestinationOption>;
  blocked_reason: ReturnReplacementBlockCode | null;
  /** User-facing reason when the $0 replacement is not possible. */
  message: string | null;
}

export interface CreateReplacementResult {
  destination: ReplacementDestination;
  /** The $0 remisión (null when the destination is a new sales order). */
  replacement: ReturnReplacementNoteRef | null;
  /** Annexed original order, or the new sales order. */
  order: ReturnReplacementOrderRef | null;
  free_of_charge?: boolean;
  return_note: ReturnReplacementNoteRef;
  original: ReturnReplacementNoteRef | null;
}

export interface DispatchNoteStats {
  total: number;
  draft: number;
  confirmed: number;
  delivered: number;
  received?: number;
  invoiced: number;
  voided: number;
  /** Bidirectional breakdowns (ref plan Remisiones Bidireccionales — R2). */
  by_direction?: { outbound: number; inbound: number };
  by_subtype?: Partial<Record<DispatchNoteSubtype, number>>;
}

export interface DispatchNoteQuery {
  status?: DispatchNoteStatus;
  direction?: DispatchNoteDirection;
  subtype?: DispatchNoteSubtype;
  reason?: DispatchNoteReason;
  customer_id?: number;
  sales_order_id?: number;
  date_from?: string;
  date_to?: string;
  search?: string;
  page?: number;
  limit?: number;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
}

export interface PaginatedDispatchNotesResponse {
  data: DispatchNote[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  };
}

export interface CreateDispatchNoteItemDto {
  product_id: number;
  product_variant_id?: number;
  location_id?: number;
  ordered_quantity: number;
  dispatched_quantity: number;
  unit_price?: number;
  discount_amount?: number;
  tax_amount?: number;
  lot_serial?: string;
  sales_order_item_id?: number;
}

export interface CreateDispatchNoteDto {
  customer_id: number;
  /** Ubicación/establecimiento del cliente (addresses.id); solo al crear. */
  customer_address_id?: number;
  sales_order_id?: number;
  dispatch_location_id?: number;
  emission_date?: string;
  agreed_delivery_date?: string;
  notes?: string;
  internal_notes?: string;
  currency?: string;
  items: CreateDispatchNoteItemDto[];
}

/**
 * QUI-431 — Mirror of backend `ConfirmDispatchNoteItemSerialsDto`. Maps a
 * serialized dispatch-note line to the serials that satisfy it. For each
 * serialized line the backend requires exactly `dispatched_quantity` valid
 * serials (pool-resolved `serial_ids` + free-text `serial_numbers`); otherwise
 * it raises `SERIAL_REQUIRED_001` and leaves the note in draft.
 */
export interface ConfirmDispatchNoteItemSerialsDto {
  /** The `dispatch_note_items.id` of the serialized line. */
  dispatch_note_item_id: number;
  /** In_stock pool serial ids picked for this line. */
  serial_ids?: number[];
  /** Free-text serials (resolved-or-created by the backend) for this line. */
  serial_numbers?: string[];
}

/**
 * QUI-431 — Mirror of backend `ConfirmDispatchNoteDto`. Body for
 * `POST /store/dispatch-notes/:id/confirm`. When the note has no serialized
 * lines, `item_serials` is omitted and the body is `{}`.
 */
export interface ConfirmDispatchNoteDto {
  item_serials?: ConfirmDispatchNoteItemSerialsDto[];
}

/**
 * Mirror of backend `CreateFromOrderItemDto` (apps/backend/.../dto/create-from-order.dto.ts).
 * Items are keyed by `order_item_id` + the quantity to dispatch.
 */
export interface CreateDispatchFromOrderItemDto {
  order_item_id: number;
  dispatched_quantity: number;
  location_id?: number;
  lot_serial?: string;
}

/**
 * Mirror of backend `NewRouteDto` (apps/backend/.../dto/create-from-order.dto.ts).
 * Subset of CreateDispatchRouteDto used when creating a brand-new route inline
 * from the dispatch-note creation flow. Stops are derived from the dispatch
 * note; assistants are passed as a flat list of user ids (`assistant_ids`).
 */
export interface CreateDispatchFromOrderNewRouteDto {
  driver_user_id: number;
  planned_date: string;
  vehicle_id?: number;
  assistant_ids?: number[];
  route_code?: string;
  external_driver_name?: string;
  external_driver_id_number?: string;
  is_primary_driver_external?: boolean;
  origin_location_id?: number;
  currency?: string;
  notes?: string;
}

/**
 * Mirror of backend `RouteAssignmentDto`. Determines whether the created
 * dispatch note is left unassigned (`none`), attached to an existing route
 * (`existing` + `route_id`), or attached to a brand-new route created in the
 * same transaction (`new` + `new_route`).
 */
export interface CreateDispatchFromOrderRouteAssignmentDto {
  mode: 'none' | 'existing' | 'new';
  /** Required ONLY when mode === 'existing'. */
  route_id?: number;
  /** Required ONLY when mode === 'new'. */
  new_route?: CreateDispatchFromOrderNewRouteDto;
}

/**
 * Mirror of backend `CreateFromOrderDto`. Body for
 * `POST /store/dispatch-notes/from-order/:orderId`.
 */
export interface CreateDispatchFromOrderDto {
  /** Target status of the created dispatch note. Defaults to `draft`. */
  target_status?: 'draft' | 'confirmed';
  dispatch_location_id?: number;
  agreed_delivery_date?: string;
  notes?: string;
  route_assignment?: CreateDispatchFromOrderRouteAssignmentDto;
  items: CreateDispatchFromOrderItemDto[];
}

// ============================================================================
// Bidirectional DTOs — mirrors of backend DTOs to be created in Fase 1.
// Frontend cimiento only; HTTP wiring deferred until backend exposes endpoints.
// ============================================================================

/**
 * Body for creating a transfer dispatch note (outbound or inbound).
 * `direction` determines whether origin is `from_location_id` (outbound) or
 * destination is `to_location_id` (inbound). Cross-store scope validation
 * is delegated to the backend.
 */
export interface CreateTransferDispatchDto {
  direction: DispatchNoteDirection;
  subtype: 'transfer_out' | 'transfer_in';
  reason?: DispatchNoteReason;
  from_location_id?: number;
  to_location_id?: number;
  dispatch_location_id?: number;
  notes?: string;
  internal_notes?: string;
  currency?: string;
  items: CreateDispatchNoteItemDto[];
  target_status?: 'draft' | 'confirmed';
}

/**
 * Body for creating a customer return dispatch note (inbound). Links the
 * return to the original dispatch via `related_dispatch_id` and delegates
 * financial processing to `ReturnOrdersService` on the backend.
 */
export interface CreateReturnDispatchDto {
  direction: 'inbound';
  subtype: 'customer_return';
  reason?: DispatchNoteReason;
  customer_id: number;
  related_dispatch_id?: number;
  related_order_id?: number;
  dispatch_location_id?: number;
  notes?: string;
  internal_notes?: string;
  currency?: string;
  items: CreateDispatchNoteItemDto[];
  target_status?: 'draft' | 'confirmed';
}

// ============================================================================
// Receipt scan (R4c) — multi-input purchase-receipt item import (Manual / Excel / IA)
// ============================================================================

/**
 * One line detected on a scanned purchase receipt (IA) or parsed from an
 * Excel sheet. IA/Excel produce product NAMES; `purchase_receipt` requires a
 * `product_id`, so each line must be resolved to a catalog product before it
 * becomes a `WizardItem`:
 *   - `matched_product_id != null` → added directly.
 *   - `matched_product_id == null` → surfaced in the "por vincular" list for
 *     manual product resolution.
 * Mirror of the backend `POST /store/dispatch-notes/receipt-scan` item shape.
 */
export interface ReceiptScanItem {
  product_name: string;
  sku: string | null;
  quantity: number;
  unit_price: number | null;
  matched_product_id: number | null;
  matched_variant_id: number | null;
  match_confidence: 'high' | 'low' | 'none';
}

/**
 * Response of `POST /store/dispatch-notes/receipt-scan` (multipart, field
 * `file`). The backend OCRs/parses the receipt image or PDF and best-effort
 * matches each line against the store catalog.
 */
export interface ReceiptScanResult {
  supplier_name: string | null;
  supplier_id: number | null;
  currency: string | null;
  items: ReceiptScanItem[];
  warnings?: string[];
}

/**
 * Body for creating a purchase receipt dispatch note (inbound). When
 * `purchase_order_id` is present the backend delegates to
 * `PurchaseOrdersService.receive`; otherwise it emits its own `stock_in`
 * movement.
 */
export interface CreatePurchaseReceiptDispatchDto {
  direction: 'inbound';
  subtype: 'purchase_receipt';
  reason?: DispatchNoteReason;
  supplier_id: number;
  purchase_order_id?: number;
  dispatch_location_id?: number;
  notes?: string;
  internal_notes?: string;
  currency?: string;
  items: CreateDispatchNoteItemDto[];
  target_status?: 'draft' | 'confirmed';
}
