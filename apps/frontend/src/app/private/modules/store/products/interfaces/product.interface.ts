import type { ProductUsageNature } from '../utils/usage-nature.util';
export enum ProductState {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
  ARCHIVED = 'archived',
}

export enum PricingType {
  UNIT = 'unit',
  WEIGHT = 'weight',
}

export enum ProductType {
  PHYSICAL = 'physical',
  SERVICE = 'service',
  PREPARED = 'prepared',
}

export enum ServiceModality {
  IN_PERSON = 'in_person',
  VIRTUAL = 'virtual',
  HYBRID = 'hybrid',
}

export enum ServicePricingType {
  PER_HOUR = 'per_hour',
  PER_SESSION = 'per_session',
  PACKAGE = 'package',
  SUBSCRIPTION = 'subscription',
}

export interface Product {
  id: number;
  /** Al guardar: premios de fidelidad sin reclamar de las variantes que se quitaron. */
  loyalty_notice?: string;
  store_id: number;
  // category_id removed
  brand_id?: number;
  name: string;
  slug: string;
  description?: string;
  base_price: number;
  cost_price?: number;
  profit_margin?: number;
  is_on_sale?: boolean;
  sale_price?: number;
  available_for_ecommerce?: boolean;
  is_featured?: boolean;
  allow_pos_price_override?: boolean;
  sku?: string;
  barcode?: string;
  stock_quantity?: number;
  min_stock_level?: number | null;
  reorder_point?: number | null;
  low_stock_threshold?: number | null;
  track_inventory?: boolean;
  requires_serial_numbers?: boolean;
  weight?: number;
  dimensions?: {
    length: number;
    width: number;
    height: number;
  };
  state: ProductState;
  pricing_type?: 'unit' | 'weight';
  /** Código del producto en la balanza etiquetadora (1..999999). */
  scale_code?: number | null;
  product_type?: 'physical' | 'service' | 'prepared';
  service_duration_minutes?: number;
  /** Display unit of the duration; minutes stay in `service_duration_minutes` (S2). */
  service_duration_unit?: 'minute' | 'hour' | 'day' | null;
  /** QUI-1090 — arrival time (HH:mm) told to the customer of a service that lasts days. */
  service_arrival_time?: string | null;
  /** Rental product price: a fixed pass price or the station's rate by time. */
  rental_pricing_mode?: 'fixed_price' | 'station_rate' | null;
  service_modality?: 'in_person' | 'virtual' | 'hybrid';
  service_pricing_type?:
    | 'per_hour'
    | 'per_session'
    | 'package'
    | 'subscription';
  /** QUI-1060 — datos del modo Plan (solo con `service_pricing_type = 'package'`). */
  plan_duration_days?: number | null;
  plan_duration_nights?: number | null;
  plan_price_mode?: 'per_group' | 'per_person' | null;
  plan_departure_mode?: 'fixed' | 'on_demand' | 'both' | null;
  plan_min_pax?: number | null;
  plan_max_pax?: number | null;
  plan_includes?: string | null;
  plan_excludes?: string | null;
  plan_recommendations?: string | null;
  requires_booking?: boolean;
  requires_station?: boolean;
  booking_mode?: 'provider_required' | 'free_booking' | 'hybrid';
  /** Ticket B: seats of the service without a professional (free / hybrid); null = no limit. */
  booking_slot_capacity?: number | null;
  buffer_minutes?: number;
  is_recurring?: boolean;
  recurrence_interval_days?: number | null;
  service_instructions?: string;
  is_consultation?: boolean;
  send_preconsultation?: boolean;
  consultation_template_id?: number;
  preconsultation_template_id?: number | null;
  preparation_time_minutes?: number;
  /**
   * QUI-651 — estación de preparación del plato. Solo significativo para
   * `product_type='prepared'`. `null` = cae en el KDS por defecto de la tienda,
   * que es lo que hace funcionar una tienda de una sola estación sin configurar
   * un solo plato.
   */
  kds_id?: number | null;
  /** QUI-1278 — entrega por KDS: null = según la tienda, true = sí, false = no. */
  kds_delivery?: boolean | null;
  /** QUI-1518 — en la comanda impresa: null = según la tienda, true = sí, false = no. */
  paper_delivery?: boolean | null;
  online_purchase_url?: string | null;
  online_purchase_qr_code?: string | null;
  online_purchase_domain_id?: number | null;
  online_purchase_generated_at?: string | Date | null;
  online_purchase_domain_hostname?: string | null;
  online_purchase_ready?: boolean;
  online_purchase_status_reason?:
    | 'ready'
    | 'ecommerce_not_configured'
    | 'ecommerce_domain_not_active';
  online_purchase_status_message?: string;
  final_price: number;
  /** Promoción automática vigente (`GET /store/products`), con impuesto. */
  active_promotion?: {
    type?: string;
    promotional_price: number;
    discount_percentage?: number;
    discount_amount?: number;
    max_discount_amount?: number | null;
    min_purchase_amount?: number | null;
    is_quantity_tiered?: boolean;
  } | null;
  /** QUI-1535 — precio de la variante más barata; `from`: las hay más caras. */
  variants_price?: VariantsPrice | null;
  // Multi-tarifa (Phase 4): per-product tier overrides.
  // Packaging (units-per-package) now lives on the price tier / override,
  // not on the product.
  has_multiple_price_tiers?: boolean;
  /**
   * Si la tienda en línea ofrece TAMBIÉN la unidad suelta junto a las
   * presentaciones. `undefined` en respuestas anteriores a la columna ⇒ se
   * ofrece (el default de la base es `true`).
   */
  offer_loose_unit?: boolean;
  enabled_price_tier_ids?: number[];
  // ===== Restaurant Suite toggles (Fase A defaults) =====
  // is_sellable=true, is_ingredient=false, is_combo=false, is_batch_produced=false.
  // stock_unit / purchase_unit are nullable for non-restaurant stores.
  /** Naturaleza de uso. Ausente = venta (default de la columna). */
  usage_nature?: ProductUsageNature;
  is_sellable?: boolean;
  is_ingredient?: boolean;
  is_combo?: boolean;
  /** QUI-432: productos que incluye el combo (detalle del producto). */
  combo_items?: Array<{ product_id: number; quantity: number; name: string; sku: string | null }>;
  is_batch_produced?: boolean;
  /** Dónde se produce: `kitchen` (Producción) | `plant` (Planta); null = por industria. */
  production_site?: 'kitchen' | 'plant' | null;
  /** Planta concreta cuando `production_site = plant`; null = planta principal. */
  production_plant_id?: number | null;
  /** Hotelería (R5): tipo de habitación dueño de una noche "Noche – {tipo}". */
  lodging_unit_type?: { id: number; name: string } | null;
  /** QUI-1413: stations that own this service; it is edited from them. */
  booking_stations?: Array<{ id: number; name: string }>;
  /// Appointment redesign phase 2 — whether this product is eligible
  /// to be performed at the customer's home. When false (default), the
  /// ecommerce booking flow forces `service_location_type='shop'` for
  /// this product only.
  is_eligible_for_home_service?: boolean;
  stock_unit?: string | null;
  purchase_unit?: string | null;
  purchase_to_stock_factor?: number | null;
  // ===== UoM FKs (Fase UoM) =====
  // The legacy string fields above remain for display/backfill. The FKs
  // below link the product to the global units_of_measure catalog so the
  // UI can validate dimension compatibility and show proper labels.
  stock_uom_id?: number | null;
  purchase_uom_id?: number | null;
  /**
   * A cuántas unidades de stock corresponde `base_price` (price unit de SAP).
   * Un cable medido en milímetros publica `base_price = 5000` con
   * `price_unit_quantity = 1000`: "$5.000 por metro". El total de una línea es
   * `unit_price * quantity / price_unit_quantity`; `1` es el default.
   */
  price_unit_quantity?: number | null;
  stock_uom?: { id: number; code: string; name: string; dimension: string } | null;
  purchase_uom?: { id: number; code: string; name: string; dimension: string } | null;
  /** QUI-978 — UoMs en las que se puede vender (principal + adicionales). */
  sale_uoms?: SaleUomRead[];
  created_at: Date;
  updated_at: Date;

  // Relaciones opcionales
  category?: ProductCategory;
  brand?: Brand;
  variants?: ProductVariant[];
  images?: ProductImage[];
  categories?: ProductCategory[];
  product_categories?: ProductSubCategory[]; // Updated
  product_tax_assignments?: ProductTaxAssignment[]; // Updated
  /** QUI-1208 — categoría fiscal oficial (informativa: propone el impuesto). */
  fiscal_category_code?: string | null;
  /** QUI-1208 — excluido de IVA; distinto de exento (IVA 0 %). */
  iva_excluded?: boolean;
  product_images?: ProductImage[]; // Added
  product_variants?: ProductVariant[]; // Added
  /** List flag (GET /store/products): the product sells variants. */
  has_variants?: boolean;
  /** QUI-1160 pulido — variant count from the list, even without `include_variants`. */
  variant_count?: number;
  tax_assignments?: ProductTaxAssignment[];
  stock_levels?: StockLevel[];
  inventory_batches?: InventoryBatch[];
  total_stock_available?: number;
  /** List flag (GET /store/products): el producto tiene una receta activa. */
  has_active_recipe?: boolean;
  total_stock_reserved?: number;
  image_url?: string; // Main thumbnail URL from API
  /**
   * Subcuenta PUC con la que se acredita el INGRESO de este producto al
   * facturar. `null` ⇒ cae al mapping contable por defecto de la organización,
   * que es el camino del 99% de los productos.
   */
  account_code?: string | null;
}

export interface StockLevel {
  id: number;
  product_id: number;
  location_id: number;
  quantity_on_hand: number;
  quantity_reserved: number;
  quantity_available: number;
  reorder_point?: number;
  max_stock?: number;
  inventory_locations: {
    id: number;
    name: string;
    type: string;
  };
}

export interface InventoryBatch {
  id: number;
  product_id: number;
  location_id: number;
  batch_number: string;
  quantity_initial: number;
  quantity_remaining: number;
  expiry_date?: Date;
  status: string;
  inventory_locations: {
    id: number;
    name: string;
  };
}

export interface ProductSubCategory {
  category_id: number;
  categories: ProductCategory;
}

export interface ProductVariant {
  id: number;
  product_id: number;
  sku: string;
  barcode?: string;
  name?: string;
  attributes?: Record<string, any>;
  /** Signed variant image URL (GET /store/products with include_variants). */
  image_url?: string | null;
  price_override?: number;
  cost_price?: number;
  profit_margin?: number;
  is_on_sale?: boolean;
  sale_price?: number;
  stock_quantity: number;
  track_inventory_override?: boolean | null;
  effective_track_inventory?: boolean;
  service_duration_minutes?: number;
  /** Display unit of the duration; minutes stay in `service_duration_minutes` (S2). */
  service_duration_unit?: 'minute' | 'hour' | 'day' | null;
  /** QUI-1090 — arrival time (HH:mm) told to the customer of a service that lasts days. */
  service_arrival_time?: string | null;
  service_pricing_type?: 'per_session' | 'package' | 'subscription';
  buffer_minutes?: number;
  preparation_time_minutes?: number;
  /**
   * QUI-651 — estación de preparación del plato. Solo significativo para
   * `product_type='prepared'`. `null` = cae en el KDS por defecto de la tienda,
   * que es lo que hace funcionar una tienda de una sola estación sin configurar
   * un solo plato.
   */
  kds_id?: number | null;
  /** QUI-1278 — entrega por KDS: null = según la tienda, true = sí, false = no. */
  kds_delivery?: boolean | null;
  /** QUI-1518 — en la comanda impresa: null = según la tienda, true = sí, false = no. */
  paper_delivery?: boolean | null;
  image_id?: number;
  /**
   * Subcuenta PUC propia de la variante. GANA sobre la del producto padre,
   * porque la variante es la unidad realmente vendida. `null` ⇒ hereda del
   * producto; si el producto tampoco la define, cae al ingreso por defecto.
   */
  account_code?: string | null;
  created_at: Date;
  updated_at: Date;

  // Relaciones opcionales
  product?: Product;
  image?: ProductImage;
}

export interface ProductImage {
  id: number;
  product_id?: number;
  image_url: string;
  is_main?: boolean;

  // Relaciones opcionales
  product?: Product;
}

export type CategoryState = 'active' | 'inactive';
export type BrandState = 'active' | 'inactive';

export interface ProductCategory {
  id: number;
  name: string;
  slug: string;
  description?: string | null;
  image_url?: string | null;
  is_featured?: boolean;
  state?: CategoryState;
  /**
   * Cuántos productos (no archivados) tiene la categoría. `GET /store/categories`
   * lo devuelve en cada fila (QUI-1321 lo usa para la lista de categorías del
   * modal de agregar productos a la cuenta).
   */
  product_count?: number;
  /** Cuenta de ingreso propia (subcuenta clase 4); null = mapeo por defecto. */
  account_code?: string | null;
  store_id?: number | null;
  created_at?: string | Date;
  updated_at?: string | Date;
}

export interface Brand {
  id: number;
  name: string;
  slug: string;
  description?: string | null;
  logo_url?: string | null;
  is_featured?: boolean;
  state?: BrandState;
  store_id: number;
  created_at?: string | Date;
  updated_at?: string | Date;
}

export interface CreateCategoryDto {
  name: string;
  slug?: string;
  description?: string;
  image_url?: string;
  is_featured?: boolean;
  state?: CategoryState;
  account_code?: string | null;
}

export type UpdateCategoryDto = Partial<CreateCategoryDto>;

export interface CreateBrandDto {
  name: string;
  slug?: string;
  description?: string;
  logo_url?: string;
  is_featured?: boolean;
  state?: BrandState;
}

export type UpdateBrandDto = Partial<CreateBrandDto>;

export interface CategoryQuery {
  page?: number;
  limit?: number;
  search?: string;
  state?: CategoryState | 'all';
  is_featured?: boolean;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
}

export interface BrandQuery {
  page?: number;
  limit?: number;
  search?: string;
  state?: BrandState | 'all';
  is_featured?: boolean;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
}

export interface ProductTaxAssignment {
  product_id: number;
  tax_category_id: number;
  tax_categories?: TaxCategory;
  /**
   * Override por producto del flag "incluido en el precio" (F-007/F-022).
   * GANA sobre `tax_categories.is_inclusive` y sobre el default del catálogo.
   * `undefined` en un GET viejo (pre-A.2) ⇒ se cae al catálogo (F-030).
   */
  is_inclusive?: boolean;
}

export interface TaxCategory {
  id: number;
  name: string;
  description?: string;
  rate?: number; // Keep it as optional if some APIs provide it
  /** Fiscal classification: iva | inc | ica | withholding | reteiva | reteica */
  tax_type?: string;
  tax_rates?: any[]; // Add this to match the API response
  is_inclusive?: boolean;
  store_id: number;
  created_at: Date;
  updated_at: Date;
}

// DTOs para operaciones
export interface CreateProductDto {
  name: string;
  slug?: string;
  description?: string;
  base_price: number;
  cost_price?: number;
  profit_margin?: number;
  is_on_sale?: boolean;
  sale_price?: number;
  available_for_ecommerce?: boolean;
  is_featured?: boolean;
  allow_pos_price_override?: boolean;
  sku?: string;
  barcode?: string;
  stock_quantity?: number;
  track_inventory?: boolean;
  min_stock_level?: number | null;
  requires_serial_numbers?: boolean;
  weight?: number;
  dimensions?: {
    length: number;
    width: number;
    height: number;
  };
  state?: ProductState;
  pricing_type?: 'unit' | 'weight';
  /** Código del producto en la balanza etiquetadora (1..999999). */
  scale_code?: number | null;
  product_type?: 'physical' | 'service' | 'prepared';
  service_duration_minutes?: number;
  /** Display unit of the duration; minutes stay in `service_duration_minutes` (S2). */
  service_duration_unit?: 'minute' | 'hour' | 'day' | null;
  /** QUI-1090 — arrival time (HH:mm) told to the customer of a service that lasts days. */
  service_arrival_time?: string | null;
  /** Rental product price: a fixed pass price or the station's rate by time. */
  rental_pricing_mode?: 'fixed_price' | 'station_rate' | null;
  service_modality?: 'in_person' | 'virtual' | 'hybrid';
  service_pricing_type?:
    | 'per_hour'
    | 'per_session'
    | 'package'
    | 'subscription';
  /** QUI-1060 — datos del modo Plan (solo con `service_pricing_type = 'package'`). */
  plan_duration_days?: number | null;
  plan_duration_nights?: number | null;
  plan_price_mode?: 'per_group' | 'per_person' | null;
  plan_departure_mode?: 'fixed' | 'on_demand' | 'both' | null;
  plan_min_pax?: number | null;
  plan_max_pax?: number | null;
  plan_includes?: string | null;
  plan_excludes?: string | null;
  plan_recommendations?: string | null;
  requires_booking?: boolean;
  requires_station?: boolean;
  booking_mode?: 'provider_required' | 'free_booking' | 'hybrid';
  /** Ticket B: seats of the service without a professional (free / hybrid); null = no limit. */
  booking_slot_capacity?: number | null;
  buffer_minutes?: number;
  is_recurring?: boolean;
  recurrence_interval_days?: number | null;
  service_instructions?: string;
  is_consultation?: boolean;
  send_preconsultation?: boolean;
  consultation_template_id?: number | null;
  preconsultation_template_id?: number | null;
  preparation_time_minutes?: number;
  /**
   * QUI-651 — estación de preparación del plato. Solo significativo para
   * `product_type='prepared'`. `null` = cae en el KDS por defecto de la tienda,
   * que es lo que hace funcionar una tienda de una sola estación sin configurar
   * un solo plato.
   */
  kds_id?: number | null;
  /** QUI-1278 — entrega por KDS: null = según la tienda, true = sí, false = no. */
  kds_delivery?: boolean | null;
  /** QUI-1518 — en la comanda impresa: null = según la tienda, true = sí, false = no. */
  paper_delivery?: boolean | null;
  // ===== Restaurant Suite toggles (Fase B) =====
  /** Naturaleza de uso. Ausente = venta (default de la columna). */
  usage_nature?: ProductUsageNature;
  is_sellable?: boolean;
  is_ingredient?: boolean;
  is_combo?: boolean;
  /** QUI-432: reemplaza los productos que incluye el combo. */
  combo_items?: Array<{ product_id: number; quantity: number }>;
  is_batch_produced?: boolean;
  /** Dónde se produce: `kitchen` (Producción) | `plant` (Planta); null = por industria. */
  production_site?: 'kitchen' | 'plant' | null;
  /** Planta concreta cuando `production_site = plant`; null = planta principal. */
  production_plant_id?: number | null;
  /// Appointment redesign phase 2 — whether this product is eligible
  /// to be performed at the customer's home. When false (default), the
  /// ecommerce booking flow forces `service_location_type='shop'` for
  /// this product only.
  is_eligible_for_home_service?: boolean;
  stock_unit?: string | null;
  purchase_unit?: string | null;
  purchase_to_stock_factor?: number | null;
  // ===== UoM FKs (Fase UoM) =====
  stock_uom_id?: number | null;
  purchase_uom_id?: number | null;
  /** Escala del precio: unidades de stock que cubre `base_price`. Default 1. */
  price_unit_quantity?: number | null;
  /**
   * QUI-978 — UoMs en las que se puede vender (principal + adicionales).
   * La lista reemplaza a la anterior; exactamente una principal.
   */
  sale_uoms?: SaleUomPayload[];
  brand_id?: number | null;
  category_ids?: number[];
  tax_category_ids?: number[];
  /**
   * Flag "incluido en el precio" por impuesto, filtrado a `tax_category_ids`
   * (contrato backend A.2 → `product_tax_assignments.is_inclusive`).
   * Claves string por JSON. Requiere deploy backend-primero (whitelist 400).
   */
  tax_inclusive_map?: Record<string, boolean>;
  fiscal_category_code?: string | null;
  iva_excluded?: boolean;
  images?: CreateProductImageDto[];
  variants?: CreateProductVariantDto[];
  stock_by_location?: StockByLocationDto[];
  stock_transfer_mode?: 'first' | 'distribute' | 'reset';
  variant_removal_stock_mode?: 'first' | 'distribute' | 'reset';
  // Multi-tarifa (Phase 4). Packaging lives on the tier / override.
  has_multiple_price_tiers?: boolean;
  /**
   * Si la tienda en línea ofrece TAMBIÉN la unidad suelta junto a las
   * presentaciones. `undefined` en respuestas anteriores a la columna ⇒ se
   * ofrece (el default de la base es `true`).
   */
  offer_loose_unit?: boolean;
  enabled_price_tier_ids?: number[];
  /**
   * Subcuenta PUC de ingreso del producto. `null` la limpia y devuelve el
   * producto al mapping por defecto. Ver `PUC_ACCOUNT_CODE_REGEX` en el DTO
   * del backend: solo dígitos, 4 a 20.
   */
  account_code?: string | null;
}

export interface UpdateProductDto {
  name?: string;
  slug?: string;
  description?: string;
  base_price?: number;
  cost_price?: number;
  profit_margin?: number;
  sale_price?: number;
  is_on_sale?: boolean;
  sku?: string;
  barcode?: string;
  stock_quantity?: number;
  track_inventory?: boolean;
  min_stock_level?: number | null;
  requires_serial_numbers?: boolean;
  /** Naturaleza de uso. Ausente = venta (default de la columna). */
  usage_nature?: ProductUsageNature;
  is_sellable?: boolean;
  available_for_ecommerce?: boolean;
  is_featured?: boolean;
  allow_pos_price_override?: boolean;
  weight?: number;
  dimensions?: {
    length: number;
    width: number;
    height: number;
  };
  state?: ProductState;
  pricing_type?: 'unit' | 'weight';
  /** Código del producto en la balanza etiquetadora (1..999999). */
  scale_code?: number | null;
  product_type?: 'physical' | 'service' | 'prepared';
  service_duration_minutes?: number;
  /** Display unit of the duration; minutes stay in `service_duration_minutes` (S2). */
  service_duration_unit?: 'minute' | 'hour' | 'day' | null;
  /** QUI-1090 — arrival time (HH:mm) told to the customer of a service that lasts days. */
  service_arrival_time?: string | null;
  /** Rental product price: a fixed pass price or the station's rate by time. */
  rental_pricing_mode?: 'fixed_price' | 'station_rate' | null;
  service_modality?: 'in_person' | 'virtual' | 'hybrid';
  service_pricing_type?:
    | 'per_hour'
    | 'per_session'
    | 'package'
    | 'subscription';
  /** QUI-1060 — datos del modo Plan (solo con `service_pricing_type = 'package'`). */
  plan_duration_days?: number | null;
  plan_duration_nights?: number | null;
  plan_price_mode?: 'per_group' | 'per_person' | null;
  plan_departure_mode?: 'fixed' | 'on_demand' | 'both' | null;
  plan_min_pax?: number | null;
  plan_max_pax?: number | null;
  plan_includes?: string | null;
  plan_excludes?: string | null;
  plan_recommendations?: string | null;
  requires_booking?: boolean;
  booking_mode?: 'provider_required' | 'free_booking' | 'hybrid';
  /** Ticket B: seats of the service without a professional (free / hybrid); null = no limit. */
  booking_slot_capacity?: number | null;
  buffer_minutes?: number;
  is_recurring?: boolean;
  recurrence_interval_days?: number | null;
  service_instructions?: string;
  is_consultation?: boolean;
  send_preconsultation?: boolean;
  consultation_template_id?: number | null;
  preconsultation_template_id?: number | null;
  brand_id?: number | null;
  category_ids?: number[];
  tax_category_ids?: number[];
  /**
   * Flag "incluido en el precio" por impuesto, filtrado a `tax_category_ids`
   * (contrato backend A.2 → `product_tax_assignments.is_inclusive`).
   * Claves string por JSON. Requiere deploy backend-primero (whitelist 400).
   */
  tax_inclusive_map?: Record<string, boolean>;
  fiscal_category_code?: string | null;
  iva_excluded?: boolean;
  images?: CreateProductImageDto[];
  variants?: CreateProductVariantDto[];
  stock_by_location?: StockByLocationDto[];
  stock_transfer_mode?: 'first' | 'distribute' | 'reset';
  variant_removal_stock_mode?: 'first' | 'distribute' | 'reset';
  // Multi-tarifa (Phase 4). Packaging lives on the tier / override.
  has_multiple_price_tiers?: boolean;
  /**
   * Si la tienda en línea ofrece TAMBIÉN la unidad suelta junto a las
   * presentaciones. `undefined` en respuestas anteriores a la columna ⇒ se
   * ofrece (el default de la base es `true`).
   */
  offer_loose_unit?: boolean;
  enabled_price_tier_ids?: number[];
  /** Subcuenta PUC de ingreso. `null` la limpia. Ver `CreateProductDto`. */
  account_code?: string | null;
  /**
   * QUI-978 — UoMs en las que se puede vender. La lista reemplaza a la
   * anterior; exactamente una principal.
   */
  sale_uoms?: SaleUomPayload[];
}

/** QUI-978 — fila de UoM de venta para create/update. */
export interface SaleUomPayload {
  uom_id: number;
  is_principal?: boolean;
}

/** QUI-978 — fila de UoM de venta leída del backend (con catálogo). */
export interface SaleUomRead {
  uom_id: number;
  code: string | null;
  name: string | null;
  factor_to_base: number | string | null;
  is_principal: boolean;
}

export interface CreateProductVariantDto {
  sku: string;
  name?: string;
  price_override?: number | null;
  price?: number;
  cost_price?: number;
  profit_margin?: number;
  is_on_sale?: boolean;
  sale_price?: number;
  stock_quantity?: number;
  image_id?: number | null;
  attributes?: Record<string, any>;
  variant_image_url?: string | null;
  track_inventory_override?: boolean | null;
  service_duration_minutes?: number | null;
  /** Display unit of the duration; minutes stay in `service_duration_minutes` (S2). */
  service_duration_unit?: 'minute' | 'hour' | 'day' | null;
  /** QUI-1090 — arrival time (HH:mm) told to the customer of a service that lasts days. */
  service_arrival_time?: string | null;
  service_pricing_type?: 'per_session' | 'package' | 'subscription';
  buffer_minutes?: number;
  preparation_time_minutes?: number;
  /**
   * QUI-651 — estación de preparación del plato. Solo significativo para
   * `product_type='prepared'`. `null` = cae en el KDS por defecto de la tienda,
   * que es lo que hace funcionar una tienda de una sola estación sin configurar
   * un solo plato.
   */
  kds_id?: number | null;
  /** QUI-1278 — entrega por KDS: null = según la tienda, true = sí, false = no. */
  kds_delivery?: boolean | null;
  /** QUI-1518 — en la comanda impresa: null = según la tienda, true = sí, false = no. */
  paper_delivery?: boolean | null;
  /**
   * Subcuenta PUC propia de la variante. GANA sobre la del producto padre.
   * `null` ⇒ hereda del producto.
   */
  account_code?: string | null;
}

export interface CreateProductImageDto {
  image_url: string;
  is_main?: boolean;
}

export interface StockByLocationDto {
  location_id: number;
  quantity: number;
  notes?: string;
}

// Query DTOs
/** Con impuesto; `price` incluye la promoción vigente. */
export interface VariantsPrice {
  price: number;
  regular_price: number;
  from: boolean;
}

export interface ProductQueryDto {
  page?: number;
  limit?: number;
  search?: string;
  state?: ProductState;
  store_id?: number;
  category_id?: number;
  brand_id?: number;
  include_inactive?: boolean;
  pos_optimized?: boolean;
  barcode?: string;
  include_stock?: boolean;
  product_type?: 'physical' | 'service' | 'prepared';
  // Restaurant Suite (Fase B): client-side filter — backend does not
  // currently accept these in the WHERE clause. They are forwarded anyway
  // so a future server-side filter can be enabled without touching the
  // frontend.
  is_ingredient?: boolean;
  /** Naturaleza de uso. Ausente = venta (default de la columna). */
  usage_nature?: ProductUsageNature;
  is_sellable?: boolean;
  // Hotelería (R5): true = solo noches de hotel, false = sin ellas.
  is_lodging?: boolean;
  // Producibles por lote (insumos con stock propio). El form de Producción
  // envía is_batch_produced=true; el backend lo aplica en el WHERE.
  is_batch_produced?: boolean;
  // Recetas-por-variante (paso 6): el backend lo acepta
  // (`include_variants?: boolean`, default false) y devuelve
  // `product_variants` en línea para expandir el selector de yield.
  include_variants?: boolean;
  /**
   * Ordena los `is_featured` primero (desempate por `created_at desc`).
   * Usado por el picker de productos del modal "Agregar a la cuenta" para
   * priorizar destacados en el primer lote sin paginar.
   */
  featured_first?: boolean;
  /**
   * Segundo criterio de orden: antepone los más vendidos de los últimos 30
   * días (sólo órdenes en estado de venta completada). Combinado con
   * `featured_first` da la prioridad de la grilla del POS: destacados → más
   * vendidos → resto. Sin destacados en la tienda, la lista queda ordenada
   * directamente por ventas.
   */
  best_selling_first?: boolean;
  /**
   * QUI-1535 — de menor a mayor precio de venta (el que muestra la fila), sobre
   * todo el conjunto filtrado y también con búsqueda. Sin precio, al final.
   */
  sort_by?: 'price_asc';
  /** «Ver lo importado»: `public_id` de la importación que los cargó. */
  import_run?: string;
}

// Respuestas paginadas
export interface PaginatedResponse<T> {
  data: T[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
    hasNext: boolean;
    hasPrev: boolean;
  };
}

// Estadísticas
export interface ProductStats {
  total_products: number;
  active_products: number;
  inactive_products: number;
  archived_products: number;
  low_stock_products: number;
  out_of_stock_products: number;
  total_value: number;
  categories_count: number;
  brands_count: number;
  /** Contadores de las pestañas Venta · Insumos · Uso interno. */
  usage_nature_counts?: Record<ProductUsageNature, number>;
  products_without_images?: number;
  productsGrowthRate?: number;
  activeProductsGrowthRate?: number;
  lowStockGrowthRate?: number;
  noImagesGrowthRate?: number;
}

export interface OnlinePurchaseLinkResult {
  generated: boolean;
  product_id: number;
  online_purchase_url?: string | null;
  online_purchase_qr_code?: string | null;
  qr_data_url?: string | null;
  online_purchase_domain_id?: number | null;
  domain_hostname?: string | null;
  online_purchase_generated_at?: string | Date | null;
  online_purchase_ready?: boolean;
  online_purchase_status_reason?:
    | 'ready'
    | 'ecommerce_not_configured'
    | 'ecommerce_domain_not_active';
  online_purchase_status_message?: string;
}

// Interface para gestión combinada de producto y variantes
export interface ProductVariantManagement {
  id?: number;
  sku: string;
  name?: string;
  price_override?: number;
  price?: number;
  cost_price?: number;
  profit_margin?: number;
  is_on_sale?: boolean;
  sale_price?: number;
  stock_quantity?: number;
  image_id?: number;
  image_url?: string;
  attributes?: Record<string, any>;
  attributeValues?: VariantAttributeValue[];
  isEditing?: boolean;
  isDeleted?: boolean;
}

// Interface para gestión combinada de producto y variantes
export interface ProductManagement {
  // Información básica del producto
  id?: number;
  name: string;
  slug?: string;
  description?: string;
  base_price: number;
  cost_price?: number;
  profit_margin?: number;
  is_on_sale?: boolean;
  sale_price?: number;
  available_for_ecommerce?: boolean;
  is_featured?: boolean;
  sku?: string;
  stock_quantity?: number;
  track_inventory?: boolean;
  requires_serial_numbers?: boolean;
  state?: ProductState;
  category_id?: number | null;
  brand_id?: number | null;
  category_ids?: number[];
  tax_category_ids?: number[];

  // Gestión de variantes
  hasVariants: boolean;
  variants?: ProductVariantManagement[];
  variantAttributes?: VariantAttribute[];

  // Imágenes del producto
  images?: CreateProductImageDto[];

  // Control de creación/edición
  isEditing?: boolean;
}

export interface VariantAttribute {
  id?: number;
  name: string;
  type: 'text' | 'number' | 'boolean' | 'select';
  required: boolean;
  options?: string[]; // Para tipo 'select'
}

export interface VariantAttributeValue {
  attribute_id: number;
  attribute_name: string;
  value: string | number | boolean;
}

// DTO para creación/actualización combinada
export interface ProductVariantManagementDto {
  // Datos del producto
  name: string;
  slug?: string;
  description?: string;
  base_price: number;
  cost_price?: number;
  profit_margin?: number;
  is_on_sale?: boolean;
  sale_price?: number;
  available_for_ecommerce?: boolean;
  is_featured?: boolean;
  sku?: string;
  stock_quantity?: number;
  state?: ProductState;
  category_id?: number | null;
  brand_id?: number | null;
  category_ids?: number[];
  tax_category_ids?: number[];
  images?: CreateProductImageDto[];

  // Datos de variantes
  hasVariants: boolean;
  variantAttributes?: VariantAttribute[];
  variants?: ProductVariantManagement[];
}
