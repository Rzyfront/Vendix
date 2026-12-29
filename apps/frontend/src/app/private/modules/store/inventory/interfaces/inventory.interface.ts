// Inventory Module - Core Interfaces
// Following snake_case for properties as per Context.md

import type { PurchaseDueRule } from '../services/purchase-due-rule.service';

// ============================================================
// SUPPLIER INTERFACES
// ============================================================

export type SupplierCategory = 'goods' | 'carrier' | 'service';

/**
 * Ciclo de vida del proveedor, espejo de `supplier_state_enum` en Prisma.
 *
 * - `active`: usable en flujos nuevos (OC, remisiones, rutas).
 * - `inactive`: visible en el listado pero no seleccionable.
 * - `archived`: lo que produce "Eliminar". Oculto de listados y selectores;
 *   su historia contable queda intacta y consultable con el filtro explícito.
 */
export type SupplierState = 'active' | 'inactive' | 'archived';

/** Estados asignables desde el formulario: archivar va por el flujo de eliminar. */
export type SupplierAssignableState = Exclude<SupplierState, 'archived'>;

/** Etiquetas visibles de cada estado. */
export const SUPPLIER_STATE_LABELS: Record<SupplierState, string> = {
  active: 'Activo',
  inactive: 'Inactivo',
  archived: 'Archivado',
};

/**
 * Colores de badge por estado. Hex de 7 caracteres porque `colorMap` los pasa
 * a `makeColorSoft()`, que no entiende clases de Tailwind.
 */
export const SUPPLIER_STATE_COLORS: Record<SupplierState, string> = {
  active: '#16a34a',
  inactive: '#d97706',
  archived: '#6b7280',
};

export interface Supplier {
  id: number;
  organization_id?: number;
  name: string;
  code: string;
  contact_person?: string;
  email?: string;
  phone?: string;
  mobile?: string;
  website?: string;
  tax_id?: string;
  /** Código DIAN del tipo de documento ('31' = NIT). */
  document_type?: string | null;
  /** DV del NIT; solo aplica cuando `document_type` es '31'. */
  verification_digit?: string | null;
  // Fiscal classification (Colombian withholdings — "el QUIEN")
  tax_regime?: string;
  person_type?: string;
  is_self_withholder?: boolean;
  payment_terms?: string;
  currency?: string;
  lead_time_days?: number;
  notes?: string;
  state: SupplierState;
  // Plan Despacho Economía — FASE 1 paso 7. `carrier` enables AP+withholding
  // on route close (paso 17). Bank columns are required when supplier_category
  // is `carrier` (ap-bank-export.service.ts ya las lee).
  supplier_category?: SupplierCategory;
  bank_name?: string;
  bank_account_number?: string;
  bank_account_type?: string;
  /**
   * CP-ID-VNDX-2026-08-18-PO-PROD — F2.S1: dirección comercial del proveedor.
   * Antes no estaba en la interface; el PO detail ahora la pinta en grid.
   */
  address?: Address;
  /** Dirección fiscal tal como la devuelve la API (relación `addresses`). */
  addresses?: SupplierFiscalAddress | null;
  created_at?: string;
  updated_at?: string;
}

/** Fila de `addresses` del proveedor (columnas del backend). */
export interface SupplierFiscalAddress {
  id?: number;
  address_line1: string;
  address_line2?: string | null;
  city: string;
  state_province?: string | null;
  country_code?: string | null;
  postal_code?: string | null;
  /** Código DIAN/DIVIPOLA del municipio. */
  municipality_code?: string | null;
}

/** Dirección que se envía al guardar un proveedor (se crea o se actualiza en sitio). */
export interface SupplierAddressInput {
  address_line1: string;
  address_line2?: string;
  city: string;
  state_province?: string;
  country_code?: string;
  postal_code?: string;
  municipality_code?: string;
}

export interface CreateSupplierDto {
  document_type?: string;
  verification_digit?: string;
  address?: SupplierAddressInput;
  organization_id?: number;
  name: string;
  code: string;
  contact_person?: string;
  email?: string;
  phone?: string;
  mobile?: string;
  website?: string;
  tax_id?: string;
  // Fiscal classification (Colombian withholdings — "el QUIEN")
  tax_regime?: string;
  person_type?: string;
  is_self_withholder?: boolean;
  payment_terms?: string;
  currency?: string;
  lead_time_days?: number;
  notes?: string;
  /** `archived` no se acepta aquí: archivar va por `archiveSupplier`. */
  state?: SupplierAssignableState;
  supplier_category?: SupplierCategory;
  bank_name?: string;
  bank_account_number?: string;
  bank_account_type?: string;
}

export interface UpdateSupplierDto extends Partial<CreateSupplierDto> {}

export interface SupplierQueryDto {
  search?: string;
  /** Omitirlo excluye archivados; pasar `archived` los consulta. */
  state?: SupplierState;
  page?: number;
  limit?: number;
}

// ============================================================
// ============================================================
// LOCATION INTERFACES
// ============================================================

export type LocationType = 'warehouse' | 'store' | 'virtual' | 'transit';

export interface Address {
  id?: number;
  address_line_1: string;
  address_line_2?: string;
  city: string;
  state: string;
  country: string;
  postal_code: string;
  phone_number?: string;
  type?: string;
  is_primary?: boolean;
}

export interface InventoryLocation {
  id: number;
  organization_id: number;
  store_id?: number;
  name: string;
  code: string;
  type?: LocationType;
  is_active: boolean;
  is_default?: boolean;
  is_central_warehouse: boolean;
  address_id?: number;
  address?: Address;
  created_at?: string;
  updated_at?: string;
}

export interface CreateLocationDto {
  organization_id?: number;
  store_id?: number;
  name: string;
  code: string;
  type?: LocationType;
  is_active?: boolean;
  is_default?: boolean;
  address_id?: number;
  address?: Omit<Address, 'id'>;
}

export interface UpdateLocationDto extends Partial<CreateLocationDto> {}

// ============================================================
// PURCHASE ORDER INTERFACES
// ============================================================

export type PurchaseOrderStatus =
  | 'draft'
  | 'submitted'
  | 'approved'
  | 'ordered'
  | 'partial'
  | 'received'
  | 'cancelled';

export interface PurchaseOrderItem {
  id?: number;
  purchase_order_id?: number;
  product_id: number;
  product_variant_id?: number;
  quantity: number;
  quantity_ordered?: number;
  quantity_received?: number;
  unit_price: number;
  unit_cost?: number;
  discount_percentage?: number;
  tax_rate?: number;
  expected_delivery_date?: string;
  notes?: string;
  // Batch/lot tracking fields
  batch_number?: string;
  manufacturing_date?: string;
  expiration_date?: string;
  /**
   * QUI-1017 — por qué esta línea NO se puede recibir (stock en masa/volumen
   * sin unidad de compra o sin factor de conversión). `null` = recibible.
   * Lo calcula el backend con la misma regla que rechaza la recepción.
   */
  receipt_uom_block?: string | null;
  /** Unidades de existencias por cada una comprada (1 docena = 12). */
  purchase_factor?: number;
  // Populated fields
  product?: {
    id: number;
    name: string;
    sku?: string;
    // ===== UoM display hints (Fase UoM) =====
    stock_unit?: string | null;
    purchase_unit?: string | null;
    purchase_to_stock_factor?: number | null;
    // QUI-431: serialized product flag — drives serial capture in the receive modal.
    requires_serial_numbers?: boolean | null;
  };
  products?: {
    id: number;
    name: string;
    sku?: string;
    // ===== UoM display hints (Fase UoM) =====
    stock_unit?: string | null;
    purchase_unit?: string | null;
    purchase_to_stock_factor?: number | null;
    // QUI-431: serialized product flag — drives serial capture in the receive modal.
    requires_serial_numbers?: boolean | null;
  };
  product_variants?: {
    id: number;
    name?: string;
    sku: string;
    cost_price?: number;
    stock_quantity?: number;
    attributes?: Record<string, any>;
  };
}

export interface PurchaseOrder {
  id: number;
  /** Solo al crear: impuestos de productos que la compra no cambió. */
  tax_warning?: string;
  organization_id: number;
  order_number?: string;
  supplier_id: number;
  location_id: number;
  status: PurchaseOrderStatus;
  order_date?: string;
  expected_date?: string;
  received_date?: string;
  payment_terms?: string;
  shipping_method?: string;
  shipping_cost?: number;
  subtotal_amount?: number;
  tax_amount?: number;
  total_amount?: number;
  discount_amount?: number;
  notes?: string;
  internal_notes?: string;
  created_by_user_id?: number;
  approved_by_user_id?: number;
  created_at?: string;
  updated_at?: string;
  // Payment fields
  payment_status?: PurchaseOrderPaymentStatus;
  payment_due_date?: string;
  // QUI-1453 — regla de vencimiento a cuotas; vacía = 30 días.
  payment_due_rule?: PurchaseDueRule | null;
  payment_due_days?: number | null;
  payment_due_rule_custom?: boolean;
  // QUI-647 — modo de pago acordado: 'immediate' | 'partial' | 'deferred' |
  // 'installments'. NULL en órdenes anteriores al ticket.
  payment_plan?: string | null;
  down_payment_amount?: number | string | null;
  // Populated fields
  supplier?: Supplier;
  suppliers?: Supplier;
  location?: InventoryLocation;
  items?: PurchaseOrderItem[];
  purchase_order_items?: PurchaseOrderItem[];
}

export interface CreatePurchaseOrderDto {
  organization_id?: number;
  supplier_id: number;
  location_id: number;
  status?: PurchaseOrderStatus;
  order_date?: string;
  expected_date?: string;
  payment_terms?: string;
  shipping_method?: string;
  shipping_cost?: number;
  subtotal_amount?: number;
  tax_amount?: number;
  total_amount?: number;
  discount_amount?: number;
  notes?: string;
  created_by_user_id?: number;
  approved_by_user_id?: number;
  items: CreatePurchaseOrderItemDto[];
}

export interface CreatePurchaseOrderItemDto {
  product_id: number;
  product_variant_id?: number;
  quantity: number;
  unit_price: number;
  discount_percentage?: number;
  tax_rate?: number;
  expected_delivery_date?: string;
  notes?: string;
}

export interface UpdatePurchaseOrderDto
  extends Partial<CreatePurchaseOrderDto> {}

export interface ReceivePurchaseOrderItemDto {
  id: number;
  quantity_received: number;
  // QUI-431: real serial numbers captured during reception (manual/bulk).
  // Optional: backend auto-generates placeholders for any missing serials.
  serial_numbers?: string[];
  /**
   * QUI-855 — motivo de faltante/avería de esta línea (p. ej. "3 unidades
   * averiadas"). Se persiste en `purchase_order_reception_items.note`.
   */
  note?: string;
  // ===== QUI-425 (D2) margin UX =====
  // Optional pricing overrides captured in the confirmation modal. When
  // omitted the backend applies the cost-anchor rule (keeps base_price,
  // recomputes profit_margin from the new cost_price).
  new_base_price?: number;
  new_profit_margin?: number;
}

export interface PurchaseOrderQueryDto {
  status?: PurchaseOrderStatus;
  supplier_id?: number;
  location_id?: number;
  start_date?: string;
  end_date?: string;
  search?: string;
  page?: number;
  limit?: number;
}

// ============================================================
// INVENTORY ADJUSTMENT INTERFACES
// ============================================================

export type AdjustmentType =
  | 'damage'
  | 'loss'
  | 'theft'
  | 'expiration'
  | 'count_variance'
  | 'manual_correction'
  | 'initial_load';

export interface InventoryAdjustment {
  id: number;
  organization_id: number;
  product_id: number;
  product_variant_id?: number;
  location_id: number;
  batch_id?: number;
  adjustment_type: AdjustmentType;
  quantity_before: number;
  quantity_after: number;
  quantity_change: number;
  reason_code?: string;
  description?: string;
  created_by_user_id?: number;
  approved_by_user_id?: number;
  approved_at?: string;
  created_at?: string;
  // Populated fields
  product?: {
    id: number;
    name: string;
    sku?: string;
  };
  products?: {
    id: number;
    name: string;
    sku?: string;
  };
  product_variants?: {
    id: number;
    sku: string;
    name?: string;
  } | null;
  location?: InventoryLocation;
  inventory_locations?: {
    id: number;
    name: string;
    code: string;
    type?: string;
  };
  inventory_batches?: {
    id: number;
    batch_number: string;
    expiration_date?: string;
    quantity: number;
    quantity_used: number;
  } | null;
  created_by_user?: {
    id: number;
    user_name: string;
    email: string;
  } | null;
  approved_by_user?: {
    id: number;
    user_name: string;
    email: string;
  } | null;
}

export interface CreateAdjustmentDto {
  organization_id?: number;
  product_id: number;
  product_variant_id?: number;
  location_id: number;
  batch_id?: number;
  type: AdjustmentType;
  quantity_after: number;
  reason_code?: string;
  description?: string;
  created_by_user_id?: number;
  approved_by_user_id?: number;
}

export interface AdjustableProduct {
  id: number;
  name: string;
  sku: string | null;
  product_variant_id?: number | null;
  stock_at_location: {
    quantity_on_hand: number;
    quantity_reserved: number;
    quantity_available: number;
  };
  /** `false`: tiene apagado el control de inventario (propio o heredado). */
  manages_inventory?: boolean;
}

export interface PreselectedProduct {
  id: number;
  name: string;
  sku: string | null;
}

export interface AdjustmentItem {
  product_id: number;
  product_name: string;
  sku?: string;
  // QUI-517: requerido para que el backend resuelva la fila de stock del
  // insumo (los insumos tienen variantes para trazabilidad de empaque).
  product_variant_id?: number | null;
  stock_on_hand: number;
  type: AdjustmentType;
  quantity_after: number;
  reason_code: string;
  description: string;
  manages_inventory?: boolean;
}

export interface BatchCreateAdjustmentsRequest {
  location_id: number;
  items: {
    product_id: number;
    product_variant_id?: number | null;
    type: AdjustmentType;
    quantity_after: number;
    reason_code?: string;
    description?: string;
    /** Encender el control de inventario al aplicar este ajuste. */
    enable_inventory_control?: boolean;
  }[];
}

export interface AdjustmentQueryDto {
  organization_id?: number;
  product_id?: number;
  variant_id?: number;
  location_id?: number;
  batch_id?: number;
  type?: AdjustmentType;
  status?: 'pending' | 'approved';
  created_by_user_id?: number;
  start_date?: string;
  end_date?: string;
  /** Busca por nombre/SKU del producto y por la descripción del ajuste. */
  search?: string;
  limit?: number;
  offset?: number;
}

export interface AdjustmentListResponse {
  adjustments: InventoryAdjustment[];
  total: number;
  hasMore: boolean;
  /** Conteos sobre el filtro completo, no sobre la página visible. */
  stats: {
    total: number;
    losses: number;
    damages: number;
    corrections: number;
  };
}

// ============================================================
// INVENTORY BATCH INTERFACES (for adjustments)
// ============================================================

export interface InventoryBatch {
  id: number;
  product_id: number;
  product_variant_id?: number;
  batch_number: string;
  quantity: number;
  quantity_used: number;
  manufacturing_date?: string;
  expiration_date?: string;
  location_id?: number;
  created_at?: string;
  updated_at?: string;
  // Populated fields
  products?: {
    id: number;
    name: string;
    sku?: string;
  };
  product_variants?: {
    id: number;
    sku: string;
  } | null;
  inventory_locations?: {
    id: number;
    name: string;
    code: string;
  };
}

// ============================================================
// INVENTORY MOVEMENT INTERFACES
// ============================================================

export type MovementType =
  | 'stock_in'
  | 'stock_out'
  | 'transfer'
  | 'adjustment'
  | 'sale'
  | 'return'
  | 'damage'
  | 'expiration'
  // Suite de restaurante (movement_type_enum del backend): insumos que gasta
  // una receta o una orden de producción, y producto terminado que esta crea.
  | 'production'
  | 'consumption';

export type SourceOrderType = 'purchase' | 'sale' | 'transfer' | 'return';

export type MovementOriginDocumentType =
  | 'purchase_order'
  | 'transfer'
  | 'dispatch_note'
  | 'adjustment'
  | 'production_order'
  | 'plant_order'
  | 'layaway'
  | 'return_order';

export interface MovementOrderItem {
  product_name: string;
  variant: string | null;
  quantity: number;
  /** Unidad de venta, para `formatOrderLineQuantity` («1,35 kg», «300 g»). */
  weight?: number | null;
  weight_unit?: string | null;
  sale_unit_code_snapshot?: string | null;
  sale_quantity_snapshot?: number | null;
  stock_units_consumed?: number | null;
  products?: {
    stock_uom?: { code: string; dimension: string } | null;
  } | null;
  notes: string | null;
  kitchen_status: string | null;
  delivered_at: string | null;
  delivered_by: string | null;
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancellation_reason: string | null;
  /** Solo si ESTE movimiento nació de cancelar una parte de la línea. */
  partial_cancellation?: {
    quantity: number;
    quantity_before: number;
    cancelled_at: string;
    cancelled_by: string | null;
  } | null;
}

/** Sin permiso para ver órdenes solo llegan `order_number` y `can_open: false`. */
export interface MovementOrder {
  order_number: string;
  can_open: boolean;
  id?: number;
  created_at?: string | null;
  state?: string;
  channel?: string;
  customer_name?: string | null;
  grand_total?: number;
  pending_balance?: number;
  table?: { name: string; zone: string | null; session_id: number | null } | null;
  station?: string | null;
  attended_by?: { role: 'waiter' | 'seller'; name: string } | null;
  item?: MovementOrderItem | null;
}

/** El listado trae las tres primeras; el detalle (`GET :id`), todas. */
export interface MovementOrigin {
  type_label: string;
  reason_label: string | null;
  order_number: string | null;
  order?: MovementOrder | null;
  document?: {
    type: MovementOriginDocumentType;
    id: number;
    number: string;
    can_open: boolean;
  } | null;
  balance?: { before: number; after: number } | null;
}

export interface InventoryMovement {
  id: number;
  origin?: MovementOrigin | null;
  organization_id: number;
  product_id: number;
  product_variant_id?: number;
  from_location_id?: number;
  to_location_id?: number;
  movement_type: MovementType;
  quantity: number;
  source_order_type?: SourceOrderType;
  source_order_id?: number;
  reason?: string;
  notes?: string;
  user_id?: number;
  created_at?: string;
  // Populated fields (Prisma relation names)
  products?: {
    id: number;
    name: string;
    sku?: string;
  };
  product_variants?: {
    id: number;
    sku: string;
    name?: string;
  } | null;
  from_location?: InventoryLocation;
  to_location?: InventoryLocation;
  users?: {
    id: number;
    first_name?: string | null;
    last_name?: string | null;
    username?: string | null;
    email?: string;
  } | null;
}

export interface CreateMovementDto {
  product_id: number;
  product_variant_id?: number;
  from_location_id?: number;
  to_location_id?: number;
  movement_type: MovementType;
  quantity: number;
  source_order_type?: SourceOrderType;
  source_order_id?: number;
  reason?: string;
  notes?: string;
}

export interface MovementQueryDto {
  product_id?: number;
  location_id?: number;
  from_location_id?: number;
  to_location_id?: number;
  movement_type?: MovementType;
  user_id?: number;
  search?: string;
  start_date?: string;
  end_date?: string;
  page?: number;
  limit?: number;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
}

// ============================================================
// STOCK LEVEL INTERFACES
// ============================================================

export interface StockLevel {
  id: number;
  product_id: number;
  product_variant_id?: number;
  location_id: number;
  quantity_on_hand: number;
  quantity_reserved: number;
  quantity_available: number;
  reorder_point?: number;
  reorder_quantity?: number;
  last_counted_at?: string;
  updated_at?: string;
  // ===== Relaciones =====
  // El backend responde con los nombres de Prisma (`products`,
  // `inventory_locations`). Los alias `product`/`location` que se declaraban
  // acá nunca venían en el cuerpo, así que la pantalla de stock leía undefined
  // y mostraba "Ubicación 5" en vez del nombre de la bodega.
  products?: {
    id: number;
    name: string;
    sku?: string;
    is_ingredient?: boolean;
    stock_unit?: string | null;
    purchase_unit?: string | null;
    purchase_to_stock_factor?: number | null;
  };
  inventory_locations?: InventoryLocation;
  /** @deprecated alias legado; usar `products`. */
  product?: {
    id: number;
    name: string;
    sku?: string;
  };
  /** @deprecated alias legado; usar `inventory_locations`. */
  location?: InventoryLocation;
  // Derivados de unidad de medida que calcula el backend (ingredientes).
  sealed_units?: number | null;
  open_remaining?: number | null;
}

// ============================================================
// DASHBOARD / STATS INTERFACES
// ============================================================

export interface InventoryStats {
  total_products: number;
  total_stock_value: number;
  low_stock_items: number;
  out_of_stock_items: number;
  pending_orders: number;
  incoming_stock: number;
}

// ============================================================
// PURCHASE ORDER RECEPTION INTERFACES
// ============================================================

export interface PurchaseOrderReception {
  id: number;
  purchase_order_id: number;
  received_by_user_id: number | null;
  notes: string | null;
  received_at: string;
  received_by?: { id: number; username?: string; user_name?: string; first_name: string; last_name: string };
  items: PurchaseOrderReceptionItem[];
}

export interface PurchaseOrderReceptionItem {
  id: number;
  reception_id: number;
  purchase_order_item_id: number;
  quantity_received: number;
  purchase_order_item?: PurchaseOrderItem;
}

export interface PurchaseOrderAttachment {
  id: number;
  purchase_order_id: number;
  file_url: string;
  file_name: string;
  file_type: string;
  file_size: number;
  supplier_invoice_number: string | null;
  supplier_invoice_date: string | null;
  supplier_invoice_amount: number | null;
  notes: string | null;
  uploaded_by?: { id: number; username?: string; user_name?: string; first_name: string; last_name: string };
  download_url?: string;
  created_at: string;
}

export interface PurchaseOrderPayment {
  id: number;
  purchase_order_id: number;
  amount: number;
  payment_date: string;
  payment_method: string;
  reference: string | null;
  notes: string | null;
  created_by?: { id: number; username?: string; user_name?: string; first_name: string; last_name: string };
  created_at: string;
  /** QUI-714 — cuotas del plan a las que se aplicó el pago, y cuánto a cada una. */
  schedule_allocations?: { payment_schedule_id: number; amount: number | string }[];
  /** R9 · DT-76 — retención tardía descontada de este pago (de caja salió `amount − withholding_amount`). */
  withholding_amount?: number | string;
}

export interface PurchaseOrderTimelineEntry {
  type: 'audit' | 'reception' | 'payment' | 'attachment';
  date: string;
  data: Record<string, unknown>;
}

export type PurchaseOrderPaymentStatus = 'unpaid' | 'partial' | 'paid';

// ============================================================
// COST PREVIEW INTERFACES
// ============================================================

export interface CostPreviewItem {
  product_id: number;
  product_variant_id: number | null;
  product_name: string;
  variant_name?: string;
  current_stock: number;
  current_cost_per_unit: number;
  new_stock: number;
  new_cost_per_unit: number;
  incoming_quantity: number;
  incoming_cost: number;
  global_stock: number;
  global_cost_per_unit: number;
  is_reactivation: boolean;
  // ===== QUI-425 (D1) margin UX =====
  // Snapshot of the product (or variant, when present) base_price and
  // profit_margin at preview time. The confirmation modal uses these to
  // derive the *resulting* margin if the operator accepts the new cost
  // without overrides, and to anchor the editable margin/price inputs.
  current_base_price: number;
  current_profit_margin: number;
  // `null` when the new cost is 0 (e.g. reactivation of orphaned stock) so
  // the UI can avoid a divide-by-zero display.
  resulting_margin: number | null;
  /**
   * QUI-648 — a cuántas unidades de stock corresponde `current_base_price`.
   * `new_cost_per_unit` viene por unidad MÍNIMA y el precio por unidad de
   * PRECIO, así que restar uno del otro sin esta escala inventa el margen: un
   * cable a $5.000 el metro con stock en milímetros mostraría el precio del
   * metro contra el costo del milímetro. El backend ya lo emite saneado (≥ 1);
   * es opcional porque las filas de producto nuevo se sintetizan en el cliente.
   */
  price_unit_quantity?: number;
  /**
   * QUI-645 — row synthesized on the CLIENT for a product that does not exist
   * yet (prebulk). The backend never emits it: a new product has no stock, no
   * previous cost and no catalog price to look up. It carries `product_id` as
   * a NEGATIVE index-derived value so the override map can key on it without
   * colliding with a real product.
   */
  is_new_product?: boolean;
  /**
   * Desglose de IVA de la línea entrante, emitido por el backend con la misma
   * derivación que persiste la recepción (`deriveLineTax`).
   *
   * Sirve para contrastar el costo que entra a inventario contra lo que
   * realmente se desembolsa. Cuidado al usarlos: si la organización NO es
   * responsable de IVA, el impuesto YA está sumado dentro de
   * `new_cost_per_unit`, y volver a sumarlo lo contaría dos veces. La bandera
   * que resuelve cuál de los dos casos aplica es `vat_responsible`, en la
   * respuesta.
   */
  incoming_tax_per_unit?: number;
  incoming_tax_amount?: number;
  /** Bruto de la línea tal como se tecleó, antes del split de IVA. */
  incoming_gross_cost?: number;
  /** Neto unitario tras descuento — la base sobre la que se derivó el IVA. */
  unit_price_net?: number;
  /** Modo resuelto de la línea: si el precio tecleado ya traía el IVA dentro. */
  effective_include?: boolean;
}

export interface CostPreviewResponse {
  costing_method: 'cpp' | 'fifo';
  /**
   * Si la organización es responsable de IVA. Cambia el SIGNIFICADO de
   * `new_cost_per_unit`, no solo su valor:
   *
   * - `true`  → el costo es el NETO; el IVA es descontable (240804) y vuelve
   *             vía la declaración, así que no es costo y el margen se calcula
   *             sobre esta cifra.
   * - `false` → el IVA ya está CAPITALIZADO dentro del costo, porque sin
   *             responsabilidad no hay a quién descontárselo.
   *
   * Sin este dato la vista no puede explicar su propio número, y el operador
   * calcula su margen sobre él. Opcional porque las filas de producto nuevo se
   * sintetizan en el cliente.
   */
  vat_responsible?: boolean;
  items: CostPreviewItem[];
}

export interface CostPreviewRequest {
  location_id: number;
  items: Array<{
    product_id: number;
    product_variant_id?: number;
    quantity: number;
    unit_cost: number;
  }>;
}

// ============================================================
// API RESPONSE WRAPPERS
// ============================================================

export interface ApiResponse<T> {
  success: boolean;
  data: T;
  message?: string;
}

export interface PaginatedResponse<T> {
  data: T[];
  total: number;
  has_more: boolean;
}

/**
 * Shape of a successful paginated response from the backend
 * (ResponseService.paginated()). The data array is the current page slice
 * and meta carries total / page / limit / totalPages + nav flags.
 */
export interface PaginatedApiResponse<T> {
  success: boolean;
  message?: string;
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPreviousPage: boolean;
  };
}

/**
 * QUI-656 — resumen del perfil del proveedor.
 *
 * `outstanding_debt` y `committed_amount` van SEPARADOS a propósito: el primero
 * es deuda formalizada en `accounts_payable` (cuadra contra contabilidad); el
 * segundo son OCs aprobadas que todavía no generaron CxP, porque la CxP nace
 * atada a la recepción. Sumarlos daría un número que no cuadra con ningún libro.
 */
export interface SupplierSummary {
    supplier_id: number;
    supplier_name: string;
    /** Identidad completa; viaja acá porque `GET /:id` no alcanza a los de organización. */
    supplier: Supplier;
    total_orders: number;
    /** SUM(subtotal_amount) — SIN IVA, igual que el Resumen de Compras. */
    total_purchased: number;
    average_order_value: number;
    outstanding_debt: number;
    overdue_debt: number;
    max_days_overdue: number;
    committed_amount: number;
    committed_orders: number;
    /**
     * CP-ID-VNDX-2026-08-18-PO-PROD — F1.S8 / F2.S3: stats cards nuevas.
     * ytd_purchases: SUM(subtotal) desde el 1-ene del año corriente.
     * open_pos_count: count de POs en 'approved'|'partial'.
     */
    ytd_purchases: number;
    open_pos_count: number;
    last_order_date: string | null;
    /** Universo agregado: ORGANIZATION suma todas las tiendas. */
    scope: 'ORGANIZATION' | 'STORE';
}

export interface SupplierPurchaseOrderRow {
    id: number;
    order_number: string;
    status: string;
    payment_status: string;
    payment_plan?: string | null;
    payment_due_date?: string | null;
    subtotal_amount: string | number;
    tax_amount: string | number;
    total_amount: string | number;
    supplier_invoice_number: string | null;
    order_date: string | null;
    expected_date: string | null;
    received_date: string | null;
    /**
     * CP-ID-VNDX-2026-08-18-PO-PROD — F1.S10: enriquecido en backend.
     * Próxima fecha de pago planeada (scheduled_date planned ASC) o
     * fallback a payment_due_date. `null` si no hay plan ni due_date.
     */
    next_payment_date?: string | null;
    next_payment_due_in_days?: number | null;
}

/**
 * CP-ID-VNDX-2026-08-18-PO-PROD — F1.S9: desglose "Cuota N de M" en CxP.
 * `null` cuando la CxP no proviene de un PO con plan de pagos.
 */
export interface PayableInstallmentInfo {
    po_id: number;
    payment_plan: string | null;
    installment_number: number | null;
    total_installments: number;
}

export interface SupplierPayableRow {
    id: number;
    document_number: string | null;
    source_type: string;
    source_id: number | null;
    original_amount: string | number;
    paid_amount: string | number;
    balance: string | number;
    due_date: string;
    status: string;
    days_overdue: number;
    installment_info?: PayableInstallmentInfo | null;
}

// QUI-575 — Per-order active reservations of a product (read model).
export type ProductReservationRefType =
  | 'order'
  | 'transfer'
  | 'adjustment'
  | 'layaway'
  | 'dispatch_note';

export interface ProductReservationRow {
  id: number;
  product_id: number;
  product_variant_id: number | null;
  variant_name: string | null;
  location_id: number;
  location_name: string | null;
  quantity: number;
  created_at: string | null;
  expires_at: string | null;
  reserved_for_type: ProductReservationRefType;
  reserved_for_id: number;
  reference_number: string | null;
  customer_name: string | null;
}

export interface ProductReservationsSummary {
  total_quantity: number;
  reservation_count: number;
  reference_count: number;
  order_count: number;
}

export interface ProductReservationsResult {
  rows: ProductReservationRow[];
  summary: ProductReservationsSummary;
}
