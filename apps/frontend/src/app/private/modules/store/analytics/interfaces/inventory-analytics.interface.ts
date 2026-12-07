import { DateRangeFilter } from './analytics.interface';

// Inventory Summary
/**
 * Resumen de Inventario: a snapshot of the store's stock RIGHT NOW (not a
 * period). Counts, value and units come from the same stock_levels read.
 */
export interface InventorySummary {
  /** Active, inventory-tracked products (SKU = product). */
  total_sku_count: number;
  /** Identical to the Valoración total for the same store. */
  total_stock_value: number;
  low_stock_count: number;
  out_of_stock_count: number;
  low_stock_percentage: number;
  out_of_stock_percentage: number;
  total_quantity_on_hand: number;
  /** SKUs (same universe as `total_sku_count`) with stock that entered the value at $0 (no cost recorded). */
  skus_without_cost_layer: number;
  coverage: InventoryStockValueCoverage;
  /** ISO instant the snapshot was taken. */
  as_of: string;
  /** Store IANA timezone used to render `as_of`. */
  timezone: string;
}

/** How much of the on-hand stock has a real cost behind its value. */
export interface InventoryStockValueCoverage {
  units_total: number;
  units_without_cost: number;
  /** 0..1, 1 = every unit has a cost. */
  coverage_ratio: number;
  /** false when part of the stock entered the value at $0. */
  is_authoritative: boolean;
}

// Stock Level Report
export interface StockLevelReport {
  product_id: number;
  product_name: string;
  sku: string;
  image_url?: string;
  quantity_on_hand: number;
  quantity_reserved: number;
  quantity_available: number;
  reorder_point: number;
  cost_per_unit: number;
  total_value: number;
  /** QUI-1086: `false` = part of the stock has no recorded cost (valued at 0). */
  has_cost?: boolean;
  status: 'in_stock' | 'low_stock' | 'out_of_stock' | 'overstock';
  days_of_stock?: number;
}

// Stock Movement Report
/** `movement_type_enum` of `inventory_movements`. */
export type StockMovementType =
  | 'stock_in'
  | 'stock_out'
  | 'transfer'
  | 'adjustment'
  | 'sale'
  | 'return'
  | 'damage'
  | 'expiration'
  | 'production'
  | 'consumption';

/** `source_order_type_enum`: which document `reference_id` points to. */
export type StockMovementReferenceType = 'purchase' | 'sale' | 'transfer' | 'return';

/**
 * One row of `GET store/analytics/inventory/movements`.
 * `date` is the raw UTC instant (ISO); format it in the STORE timezone.
 * Missing values come as `null` (never `'Unknown'` or `''`).
 */
export interface StockMovementReport {
  id: number;
  date: string | null;
  product_id: number;
  product_name: string | null;
  sku: string | null;
  movement_type: StockMovementType;
  quantity: number;
  from_location: string | null;
  to_location: string | null;
  reason: string | null;
  user_name: string | null;
  /** Id of the source document; `null` when the movement did not record it. */
  reference_id: string | null;
  reference_type: StockMovementReferenceType | null;
  source_module: string | null;
}

// Inventory Valuation
export interface InventoryValuation {
  location_id: number;
  location_name: string;
  total_quantity: number;
  total_value: number;
  average_cost: number;
  percentage_of_total: number;
}

// Inventory Aging
export interface InventoryAging {
  product_id: number;
  product_name: string;
  sku: string;
  quantity_on_hand: number;
  days_without_movement: number;
  last_movement_date: string;
  status: 'active' | 'slow' | 'dead';
}

// Expiring Product
export interface ExpiringProduct {
  product_id: number;
  product_name: string;
  sku: string;
  lot_number: string;
  expiration_date: string;
  quantity: number;
  days_until_expiry: number;
  status: 'ok' | 'warning' | 'critical' | 'expired';
}

// Movement Summary (aggregated by type)
export interface MovementSummaryItem {
  movement_type: string;
  count: number;
  total_quantity: number;
  percentage: number;
}

// Movement Trend (time-series)
export interface MovementTrend {
  period: string;
  stock_in: number;
  stock_out: number;
  adjustments: number;
  transfers: number;
  total: number;
}

// Ingredient Consumption
export interface IngredientConsumptionAnalyticsRow {
  section: string;
  ingredient_id: number;
  ingredient_name: string;
  ingredient_sku: string | null;
  ingredient_unit: string;
  dish_id: number | null;
  dish_name: string;
  dish_quantity: number;
  consumed_quantity: number;
  unit: string;
  unit_cost: number;
  total_cost: number;
  orders_count: number;
}

export interface IngredientConsumptionMeta {
  totals: {
    total_cost: number;
    total_ingredients: number;
    total_dishes: number;
    total_movements: number;
  };
  pagination?: {
    page: number;
    limit: number;
    total: number;
    pages: number;
  };
}

// Query DTO for Inventory Analytics
export interface InventoryAnalyticsQueryDto {
  date_range?: DateRangeFilter;
  location_id?: number;
  category_id?: number;
  status?: 'in_stock' | 'low_stock' | 'out_of_stock' | 'overstock';
  movement_type?: string;
  granularity?: 'hour' | 'day' | 'week' | 'month' | 'year';
  days_threshold?: number;
  group_by?: 'ingredient' | 'dish';
  page?: number;
  limit?: number;
  sort_by?: string;
  sort_order?: 'asc' | 'desc';
}


// ─── Producción y consumo por planta (QUI-1013 fase 2) ───────────────────────

export interface ProductionByPlantRow {
  plant_id: number | null;
  plant_name: string;
  orders_count: number;
  produced_qty: number;
  /** Costo planificado de lo producido (proporcional en órdenes parciales). */
  standard_cost: number;
  actual_cost: number;
  cost_variance: number;
  avg_unit_cost: number;
}

/** Sin total de cantidad: las plantas producen en unidades distintas. */
export interface ProductionByPlantTotals {
  orders_count: number;
  standard_cost: number;
  actual_cost: number;
  cost_variance: number;
  plants_count: number;
}

export interface ConsumptionByPlantRow {
  /** `plant_id:product_id`: el mismo insumo aparece una vez por planta. */
  row_key: string;
  plant_id: number | null;
  plant_name: string;
  product_id: number;
  supply_name: string;
  sku: string | null;
  unit: string | null;
  consumed_qty: number;
  total_cost: number;
}

export interface ConsumptionByPlantTotals {
  total_cost: number;
  consumed_lines: number;
  plants_count: number;
}
