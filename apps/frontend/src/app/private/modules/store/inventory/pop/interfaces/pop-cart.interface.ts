/**
 * POP (Point of Purchase) Cart Models
 * Based on POS cart patterns but adapted for purchase orders
 */

import { WithholdingLine } from '../../../withholding-tax/interfaces/withholding.interface';
import type {
  ImportDocumentLineUnmatched,
  MixedCost,
} from '../../../settings/imports/services/document-lines.api';
import type {
  PurchaseLineTaxInput as KernelPurchaseLineTaxInput,
  PurchaseTaxBaseMode,
  PurchaseTaxCalcMode,
  PurchaseTaxType,
} from '@money-kernel/purchase-line-taxes';

export type {
  KernelPurchaseLineTaxInput,
  PurchaseTaxBaseMode,
  PurchaseTaxCalcMode,
  PurchaseTaxType,
};

// ============================================================================
// Base Entity Interfaces (defined first to avoid forward reference issues)
// ============================================================================

/**
 * Product interface (simplified for POP)
 */
export interface PopProduct {
  id: number;
  name: string;
  code?: string;
  barcode?: string;
  price?: number;
  cost?: number;
  cost_price?: number;
  stock?: number;
  stock_quantity?: number;
  min_stock_level?: number | null;
  reorder_point?: number | null;
  low_stock_threshold?: number | null;
  track_inventory?: boolean;
  image_url?: string;
  category_id?: number;
  is_active?: boolean;
  is_on_sale?: boolean;
  sale_price?: number;
  pricing_type?: 'unit' | 'weight';
  product_variants?: PopProductVariant[];
  requires_batch_tracking?: boolean;
  /** QUI-978 — UoM de compra persistida (el listado la trae; fallback del sufijo). */
  purchase_uom_id?: number | null;
  /** S13c — unidades de venta persistidas: hidratan la sección «Unidad de venta» del modal. */
  stock_uom_id?: number | null;
  sale_uoms?: ReadonlyArray<{
    uom_id: number | string;
    is_principal?: boolean;
  }> | null;
  price_unit_quantity?: number | string | null;
  scale_code?: number | null;
}

/**
 * Product variant for POP selection
 */
export interface PopProductVariant {
  id: number;
  name?: string;
  sku: string;
  cost_price?: number;
  stock_quantity?: number;
  low_stock_threshold?: number | null;
  attributes?: Record<string, any>;
}

/**
 * Supplier interface for header selection
 */
export interface PopSupplier {
  id: number;
  name: string;
  code?: string;
  email?: string;
  phone?: string;
  tax_id?: string;
  is_active?: boolean;
}

/**
 * Location/Warehouse interface for header selection
 */
export interface PopLocation {
  id: number;
  name: string;
  code?: string;
  type?: string;
  is_active?: boolean;
}

// ============================================================================
// Type Definitions
// ============================================================================

/**
 * Shipping method options
 */
export type ShippingMethod =
  | 'supplier_transport'
  | 'freight'
  | 'pickup'
  | 'other';

/**
 * Payment term presets
 */
export type PaymentTermPreset =
  | 'immediate'
  | 'net_15'
  | 'net_30'
  | 'net_60'
  | 'net_90'
  | 'custom';

// ============================================================================
// POP-Specific Interfaces
// ============================================================================

/**
 * Lot/Batch information for purchase order items
 */
export interface LotInfo {
  batch_number?: string;
  manufacturing_date?: Date;
  expiration_date?: Date;
}

/**
 * S13d — configuración «Unidad de venta» que el modal del POP entrega cuando la
 * persona tocó la sección. Mismos nombres que el ítem de la orden de compra
 * (`PurchaseOrderItemDto`); `sale_uoms: []` significa «pieza». Sin tocar la
 * sección no se emite nada (compatibilidad, S6).
 */
export interface PopSaleUnitConfig {
  sale_uoms: Array<{ uom_id: number; is_principal?: boolean }>;
  scale_code: number | null;
  pricing_type: 'unit' | 'weight';
  stock_uom_id: number | null;
  purchase_uom_id: number | null;
  /** Solo tras confirmar el diálogo «Convertir existencias» (S9). */
  stock_uom_conversion?: 'convert';
}

/**
 * QUI-648 — presentación con precio propio («Precio especial por
 * presentación»). Campos `sale_unit_*` del ítem de compra.
 */
export interface PopSaleUnitTier {
  sale_unit_name?: string;
  sale_unit_units_per_package?: number;
  sale_unit_price?: number;
  sale_unit_profit_margin?: number;
  sale_unit_is_default?: boolean;
}

/**
 * Pre-bulk product data (temporary products not in catalog)
 */
export interface PreBulkData {
  name: string;
  code?: string;
  barcode?: string;
  description?: string;
  product_type?: string;
  track_inventory?: boolean;
  min_stock_level?: number | null;
  pricing_type?: string;
  tax_category_ids?: number[];
  state?: string;
  weight?: number;
  available_for_ecommerce?: boolean;
  is_featured?: boolean;
  allow_pos_price_override?: boolean;
  has_multiple_price_tiers?: boolean;
  // Packaging (units-per-package) is no longer a product field — it lives on
  // the price tier / per-product tier override. Removed from POP prebulk data.
  base_price?: number;
  profit_margin?: number;
  brand_id?: number | string;
  category_ids?: number[] | string;
  is_on_sale?: boolean;
  sale_price?: number;
  /**
   * Fase 3 (insumos desde compra): marca el producto nuevo como insumo.
   * Cuando es true, el backend lo crea con `is_ingredient=true` y la orden
   * se infiere como `order_type='ingredient'`. Por defecto false (retail).
   */
  is_ingredient?: boolean;
  /**
   * Exclusividad suave con `is_ingredient`: cuando se marca como insumo,
   * deja de ser vendible (`is_sellable=false`). Retail por defecto true.
   */
  is_sellable?: boolean;
  /**
   * UoM FKs capturadas en el modal prebulk cuando el producto es insumo.
   * Null para productos retail. El backend las usa al recibir para derivar
   * el `purchase_to_stock_factor` (Modelo B).
   */
  purchase_uom_id?: number | null;
  stock_uom_id?: number | null;
  /**
   * F1 (contenido por envase): cuántas unidades de STOCK trae cada unidad de
   * COMPRA cuando la compra es un envase (dimensión `count`) y el stock es
   * masa/volumen — el catálogo NO puede derivar el factor porque las
   * dimensiones difieren, así que el usuario lo teclea (entero ≥1). Viaja
   * dentro de `prebulk_data` (sobrevive la copia del carrito) y `pop.component`
   * lo mapea al item de la orden como `purchase_to_stock_factor`. Undefined en
   * retail o cuando ambas unidades comparten dimensión (el backend deriva).
   */
  contentPerPackage?: number;
  /** S13d — sección «Unidad de venta» tocada en el modal. */
  sale_unit_config?: PopSaleUnitConfig;
  sale_unit_name?: string;
  sale_unit_units_per_package?: number;
  sale_unit_price?: number;
  sale_unit_profit_margin?: number;
  sale_unit_is_default?: boolean;
}

/**
 * Cart item for purchase order
 */
/**
 * QUI-855 — un impuesto dentro de una línea multi-impuesto del carrito.
 * Espejo del `PurchaseOrderItemTaxDto` del backend (contrato del request). Los
 * tipos de tipo/modo salen del kernel `purchase-line-taxes`; la única
 * diferencia con `KernelPurchaseLineTaxInput` es el nombre de la tasa
 * (`tax_rate` en el wire, `rate` en el kernel).
 *
 * `is_inclusive: undefined` hereda el modo efectivo de la línea. INC/ICUI/IBUA
 * siempre capitalizan al costo (el kernel lo fuerza); `add_to_cost` sólo es
 * editable para IVA.
 */
export interface PopLineTax {
  tax_type: PurchaseTaxType;
  tax_rate_id?: number;
  tax_name?: string;
  /** PORCENTAJE (19 = 19%), nunca fracción. Sin valor en IBUA (monto fijo). */
  tax_rate?: number | null;
  calc_mode?: PurchaseTaxCalcMode;
  /** Pesos por unidad (calc_mode = fixed_per_unit, IBUA). */
  fixed_amount_per_unit?: number | null;
  base_mode?: PurchaseTaxBaseMode;
  sequence?: number;
  is_inclusive?: boolean;
  add_to_cost?: boolean;
  /** Monto de línea impreso por el proveedor; reemplaza el calculado. */
  amount_override?: number | null;
}

/**
 * QUI-855 — factura escaneada que se adjunta a la OC. `key` es la KEY de S3
 * devuelta por `POST purchase-orders/scan` (nunca una URL firmada). Los
 * `supplier_invoice_*` son los datos de cabecera del escaneo, ya revisados.
 */
export interface PopScanAttachment {
  key: string;
  file_name: string;
  file_type: string;
  file_size: number;
  supplier_invoice_number?: string;
  supplier_invoice_date?: string;
  supplier_invoice_amount?: number;
}

export interface PopCartItem {
  id: string;
  product: PopProduct;
  variant?: PopProductVariant | null;
  quantity: number;
  unit_cost: number;
  /**
   * QUI-661 — descuento comercial de la línea en PORCENTAJE ENTERO (0-100).
   * Es lo que el operador TECLEA a mano en el carrito, y la procedencia que se
   * conserva cuando el descuento nació de un porcentaje. NO es la fuente de
   * verdad cuando `discount_amount > 0`: ahí pierde por precedencia.
   */
  discount: number;
  /**
   * QUI-661 / paridad escáner de facturas — descuento comercial de la línea en
   * DINERO, sobre base NETA (el mismo neto que `unit_cost` ya expresa).
   *
   * Es la FUENTE DE VERDAD del descuento de la línea y GANA sobre `discount`
   * (%). Espejo exacto de la precedencia del backend: en
   * `PurchaseOrdersService.deriveLineTax` un `discount_amount > 0` gana sobre
   * `discount_percentage`, y `utils/purchase-line-tax.util.ts` la replica.
   *
   * Existe porque la factura del proveedor imprime PESOS, no porcentajes.
   * Convertir esos pesos a un porcentaje entero (`Math.round`) degradaba la
   * cifra y movía dinero de una línea a otra al prorratearse por cabecera —
   * y las capas de costo FIFO se escriben POR LÍNEA, así que ese movimiento
   * corrompe el costeo. Undefined ⇒ la línea usa `discount` (%).
   */
  discount_amount?: number;
  /**
   * IVA cycle (F1): tax rate captured MANUALLY for this line, as a
   * percentage (e.g. 19 for standard Colombian IVA, 0 for exempt).
   * `null` ⇒ la tasa nunca se capturó (ya no se siembra un 19 silencioso):
   * el carrito marca `tax_needs_review` y el impuesto vale 0 hasta confirmarla.
   */
  tax_rate: number | null;
  /**
   * La tasa vino vacía (sin catálogo ni escáner) y el operador aún no la
   * confirmó. El componente muestra «Confirma el impuesto».
   */
  tax_needs_review?: boolean;
  /**
   * El kernel rechazó la combinación de impuestos de la línea (la vista previa
   * no puede calcularla). Mensaje para el operador; bloquea el envío igual
   * que `tax_needs_review`. Lo escribe quien detecte el fallo del kernel.
   */
  tax_error?: string;
  /**
   * IVA cycle (F1): tax classification for this line. Defaults to 'iva'.
   * Passed through to the backend as-is (backend is the source of truth).
   */
  tax_type?: string;
  /**
   * QUI-855 — N impuestos de esta línea. Cuando tiene elementos REEMPLAZA al
   * par legacy `tax_rate`/`tax_type` en el backend (`deriveLineTaxes`); la
   * fila legacy sigue espejando el PRIMER impuesto para lectores viejos.
   * `add_to_cost: true` capitaliza ese impuesto al costo (estilo IBUA/ICUI).
   */
  taxes?: PopLineTax[];
  /**
   * IVA cycle (F1): per-line override of the header `prices_include_tax`
   * mode (mixed invoices). When set, it inverts/overrides the header mode
   * for THIS line only: `effective_include = prices_include_tax ?? header`.
   * `undefined` means the line inherits the header mode.
   */
  prices_include_tax?: boolean;
  /**
   * Net (pre-tax) line subtotal = `unit_price_net * quantity` derived from
   * the effective include mode. IVA cycle (F1) redefines `subtotal` to be
   * NET so the summary shows Subtotal(neto) / IVA / Total.
   */
  subtotal: number;
  tax_amount: number;
  total: number;
  // Optional lot information
  lot_info?: LotInfo;
  notes?: string;
  // Pre-bulk flag (temporary product not in catalog)
  is_prebulk?: boolean;
  prebulk_data?: PreBulkData;
  /**
   * Fase 3: UoM FKs the backend uses during reception to derive
   * `purchase_to_stock_factor` (Modelo B). Required when the parent PO
   * has `order_type='ingredient'`; the cart shows a live capacity preview
   * (e.g. "1 L = 1000 ml") to make the user's intent explicit.
   */
  purchase_uom_id?: number | null;
  stock_uom_id?: number | null;
  /**
   * F1 (contenido por envase): factor manual envase→stock (entero ≥1) para el
   * caso count→masa/volumen. Espejo del campo homónimo en `prebulk_data`; se
   * mapea al `purchase_to_stock_factor` del item de la orden. Undefined cuando
   * el backend puede derivar el factor por UoM (misma dimensión) o en retail.
   */
  contentPerPackage?: number;
  /** S13d — configuración de «Unidad de venta» (solo si se tocó la sección). */
  sale_unit_config?: PopSaleUnitConfig;
  /** QUI-648 — presentación con precio propio (flujo configure). */
  sale_unit_tier?: PopSaleUnitTier;
  addedAt: Date;
}

/**
 * Financial summary for purchase order cart
 */
export interface PopCartSummary {
  /**
   * IVA cycle (F1): NET (pre-tax) subtotal = Σ(unit_price_net * quantity).
   * Derived from the effective include mode per line.
   */
  subtotal: number;
  /** IVA cycle (F1): total tax (IVA) = Σ line_tax. */
  tax_amount: number;
  /**
   * QUI-661 — total commercial discount already reflected in `subtotal` and
   * `tax_amount`: per-line discounts plus the general one. Shown so the user
   * sees the rebate as its own figure instead of an unexplained lower base.
   */
  discount_amount: number;
  shipping_cost: number;
  /** Gross total = subtotal (net) + tax_amount (IVA) + shipping. */
  total: number;
  itemCount: number;
  totalItems: number;
  /**
   * Net withholding the tenant PRACTICES on the supplier (role='practiced').
   * Reduces the net amount to pay the supplier. Sourced exclusively from the
   * backend preview endpoint — never computed client-side. 0 when there is no
   * supplier or no applicable withholding.
   */
  withholding_amount?: number;
  /** Resolved withholding lines for display/breakdown (preview, informative). */
  withholding_lines?: WithholdingLine[];
  /** Conceptos de honorarios o arriendo que la compra no aplicó (QUI-1208). */
  withholding_review?: string[];
  /** La mercancía va sin retefuente: falta un concepto de «Compras» (QUI-1208). */
  withholding_missing_purchase?: boolean;
  /**
   * QUI-855 — desglose por impuesto (tipo + tasa + al-costo) para el resumen.
   * Suma de `tax_amount` por grupo = `tax_amount`. Vacío ⇒ sin impuesto.
   */
  tax_groups?: PopTaxGroup[];
}

/**
 * QUI-855 — un grupo del desglose de impuestos del resumen del carrito.
 */
export interface PopTaxGroup {
  tax_type: PurchaseTaxType;
  tax_rate: number;
  taxable_amount: number;
  tax_amount: number;
  /** IBUA: monto fijo por unidad en vez de porcentaje. */
  calc_mode?: PurchaseTaxCalcMode;
  fixed_amount_per_unit?: number | null;
  /** Ese impuesto capitaliza al costo (IBUA/ICUI) en vez de ser descontable. */
  add_to_cost: boolean;
}

/** u5-20 — una importación (`<public_id>/<table_id>`) ya tomada en el borrador. */
export interface PopTakenImport {
  key: string;
  /** Líneas del carrito que trajo o a las que sumó. */
  item_ids: string[];
  /** Sus filas sin producto, hasta que la persona cierra el aviso. */
  unmatched: ImportDocumentLineUnmatched[];
}

/**
 * u5-20 — lo que «Llevar a la orden de compra» dejó en este borrador. Vive y se
 * borra con el carrito: así los avisos sobreviven a recargar, no pasan a la
 * orden siguiente y la misma importación no entra dos veces mientras queden
 * líneas suyas.
 */
export interface PopImportHandoff {
  taken: PopTakenImport[];
  /** Por línea del carrito: unidades que venían sin costo y tomaron el de otras. */
  mixed: Record<string, MixedCost>;
  /** Avisos que la persona cerró, por línea (`documentLineDismissal`). */
  dismissed: string[];
}

/**
 * Complete cart state
 */
export interface PopCartState {
  orderId?: number; // ID of the order being edited
  items: PopCartItem[];
  summary: PopCartSummary;
  /**
   * IVA cycle (F1): dominant invoice mode. `true` when the captured prices
   * already INCLUDE tax (extract IVA out of the price); `false` when tax is
   * ADDED on top of the net price. Per-line `prices_include_tax` overrides
   * this for mixed invoices.
   */
  prices_include_tax: boolean;
  /**
   * IVA cycle — maestro "¿Esta compra tiene IVA?". `false` (default) ⇒ cero
   * IVA en toda la orden: cada línea ignora su `tax_rate`, el neto = precio y
   * el resumen no muestra IVA. `true` ⇒ se aplica el IVA por línea (tasa 19%
   * por defecto) con su modo efectivo (`prices_include_tax` por línea ??
   * header). El escáner de facturas lo enciende al detectar IVA.
   */
  has_vat: boolean;
  /**
   * La persona (o la factura escaneada) ya dijo si la compra lleva IVA. Sin
   * esto, `has_vat: false` es solo el valor inicial, no una respuesta.
   */
  vat_declared?: boolean;
  /**
   * QUI-855 — factura escaneada adjunta (una por OC; un re-escaneo la
   * reemplaza). Vive en el estado que se persiste en localStorage y viaja en el
   * payload de creación de la OC.
   */
  scan_attachment?: PopScanAttachment | null;
  /** u5-20 — líneas del Importador en este borrador. Ausente sin importación. */
  import_handoff?: PopImportHandoff;
  supplierId: number | null;
  locationId: number | null;
  orderDate: Date;
  expectedDate?: Date;
  shippingMethod?: string;
  shippingCost: number;
  /**
   * CP-PURCHASE-TRANSPARENCY C.5 — qué hacer con el flete de la factura.
   *
   * - `prorate`: se reparte entre los productos según su participación en la
   *   compra, así que cada producto queda valorado con lo que REALMENTE costó
   *   ponerlo en bodega. Sube el costo unitario y con él el margen calculado.
   * - `expense`: no toca el costo de los productos; se registra como un costo
   *   de la orden. El costo unitario no se mueve.
   *
   * En los dos casos el flete se suma al total de la orden.
   *
   * `undefined` mientras no haya flete. El backend RECHAZA (HTTP 400) un
   * `shipping_cost > 0` sin modo, así que sólo viaja cuando hay flete — y sólo
   * se puede omitir mientras el flete sea cero.
   */
  shippingCostAllocation?: 'prorate' | 'expense';
  /**
   * QUI-661 — descuento comercial GENERAL sobre la factura del proveedor, en
   * dinero. El backend lo prorratea por línea contra el peso de cada una en el
   * subtotal bruto y lo aplica ANTES de derivar el IVA; no se queda en la
   * cabecera porque las capas de costo se escriben por línea y un descuento
   * que sólo vive en el header no tiene forma de llegar al costo del producto.
   */
  discountAmount: number;
  paymentTerms?: string;
  notes?: string;
  internalNotes?: string;
  status: 'draft' | 'submitted' | 'approved';
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Request to add item to cart
 */
export interface AddToPopCartRequest {
  product: PopProduct;
  variant?: PopProductVariant | null;
  quantity: number;
  unit_cost: number;
  lot_info?: LotInfo;
  notes?: string;
  is_prebulk?: boolean;
  prebulk_data?: PreBulkData;
  /**
   * Fase 4: UoM FKs preseleccionadas (p.ej. por el scanner de facturas
   * desde `uom_hint`). Se propagan al `PopCartItem` para que el backend
   * derive el `purchase_to_stock_factor` al recibir. Null en retail.
   */
  purchase_uom_id?: number | null;
  stock_uom_id?: number | null;
  /**
   * F1 (contenido por envase): factor manual envase→stock (entero ≥1) para el
   * caso count→masa/volumen. El carrito lo transporta preferentemente dentro
   * de `prebulk_data`; este campo top-level queda listo para propagación futura.
   */
  /**
   * QUI-661 Fase 4 — descuento comercial de la línea, en PORCENTAJE ENTERO
   * (10 = 10%). Es la vía de la captura MANUAL. El escáner de facturas ya NO
   * pasa por acá: emite pesos y los envía en `discount_amount`, porque
   * convertirlos a porcentaje entero degradaba la cifra.
   */
  discount?: number;
  /**
   * Paridad escáner de facturas — descuento comercial de la línea en DINERO,
   * base NETA. GANA sobre `discount` (%), igual que en el backend
   * (`deriveLineTax`: `discount_amount > 0` gana sobre `discount_percentage`).
   *
   * Se preserva en las TRES ramas de `processAddToCart` (ítem nuevo, ítem
   * existente, prebulk): un re-escaneo que sólo sumaba cantidad perdía el
   * descuento porque la rama del ítem existente hacía `...existingItem` y
   * pisaba únicamente la cantidad.
   */
  discount_amount?: number;
  contentPerPackage?: number;
  /** S13d — configuración de «Unidad de venta» (solo si se tocó la sección). */
  sale_unit_config?: PopSaleUnitConfig;
  /** QUI-648 — presentación con precio propio (flujo configure). */
  sale_unit_tier?: PopSaleUnitTier;
  /**
   * IVA cycle (F3 wiring): override de IVA por línea proveniente del escáner
   * de facturas. `tax_rate` es PORCENTAJE (19), no fracción — el escáner emite
   * fracción y `pop.component.ts` la convierte ×100 antes de llegar aquí.
   * Cuando el escáner detectó tasa, la línea entra en modo adicional
   * (`prices_include_tax=false`) porque `normalizeOcrResponse` ya aplastó el
   * `unit_cost` a neto. Ausentes ⇒ el carrito usa sus defaults (hereda header).
   */
  tax_rate?: number;
  tax_type?: string;
  prices_include_tax?: boolean;
  /**
   * QUI-855 — N impuestos de la línea (el escáner los emite cuando la factura
   * trae más de un impuesto). Último escaneo gana, igual que `tax_rate`.
   */
  taxes?: PopLineTax[];
  /** Fuerza la revision del impuesto (p.ej. linea del escaneo que no cuadra). */
  tax_needs_review?: boolean;
}

/**
 * Request to update cart item
 */
export interface UpdatePopCartItemRequest {
  itemId: string;
  quantity?: number;
  unit_cost?: number;
  lot_info?: LotInfo;
  notes?: string;
  variant?: PopProductVariant | null;
  pricing_type?: 'unit' | 'weight';
  /** Editar un ítem ya en el carrito conserva la configuración de unidades (S13c). */
  purchase_uom_id?: number | null;
  stock_uom_id?: number | null;
  contentPerPackage?: number;
  sale_unit_config?: PopSaleUnitConfig;
  sale_unit_tier?: PopSaleUnitTier;
}

/**
 * Cart validation error
 */
export interface PopCartValidationError {
  field: string;
  message: string;
}

// ============================================================================
// Unified Product Modal Result (Fase 5 — modal unificado)
// ============================================================================

/**
 * Configure-mode result. Centralized here (moved from
 * `pop-product-config-modal.component.ts`) so the discriminated union
 * below can reference it without circular imports. The modal component
 * re-exports it for backward compatibility.
 */
export interface PopProductConfigResult {
  variant?: PopProductVariant | null;
  variants?: PopProductVariant[];
  lot_info?: LotInfo;
  quantity: number;
  unit_cost: number;
  pricing_type?: 'unit' | 'weight';
  /**
   * Fase 3: UoM FKs propagated to the cart line. The modal only fills
   * these when the product is a pure ingredient and the store supports
   * the capacity (Phase 0 resolver). When null/undefined, the cart
   * leaves them null and the PO will be treated as `retail`.
   */
  purchase_uom_id?: number | null;
  stock_uom_id?: number | null;
  /**
   * F1 (contenido por envase): factor manual envase→stock (entero ≥1) capturado
   * por `pop-uom-capture` en el caso count→masa/volumen. `pop.component` lo
   * propaga al carrito y lo mapea al `purchase_to_stock_factor` del item de la
   * orden. Undefined cuando el backend deriva el factor por UoM o en retail.
   */
  contentPerPackage?: number;
  /**
   * QUI-978 — Factor compra→stock (unidades de inventario por unidad de compra,
   * p. ej. kg→g = 1000) resuelto en el modal para expresar `variant.cost_price`
   * (guardado por unidad de inventario) en la unidad de compra en la ruta
   * multivariante.
   */
  purchase_to_stock_factor?: number | null;
  /** S13d — sección «Unidad de venta» tocada; ausente = comportamiento legado. */
  sale_unit_config?: PopSaleUnitConfig;
  /** QUI-648 — «Precio especial por presentación». */
  sale_unit_tier?: PopSaleUnitTier;
}

/**
 * Discriminated union emitted by the unified product modal
 * (`PopProductConfigModalComponent` in `mode: 'create' | 'configure'`).
 *
 * The shape is a 1:1 mapping to the payloads the cart already accepts:
 * - `create`     → `addToCart({ is_prebulk: true, prebulk_data, quantity, unit_cost, notes })`
 * - `configure`  → `addToCart` / `updateCartItem` with `variant`, `variants`, `lot_info`,
 *                  `pricing_type`, `unit_cost`, and optional UoM FKs.
 *
 * The discriminated `mode` lets the orchestrator (`pop.component.ts`) route
 * the result to the existing cart calls without changes to
 * `cartToPurchaseOrderRequest`.
 */
export type PopProductModalResult =
  | {
      mode: 'create';
      prebulkData: PreBulkData;
      quantity: number;
      unit_cost: number;
      notes?: string;
    }
  | (PopProductConfigResult & { mode: 'configure' });
