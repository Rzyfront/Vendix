/**
 * Manufactura MVP — contrato compartido con `/store/manufacturing/*`.
 *
 * Fórmula = receta (`recipes`) + `code`, `version`, `status`.
 * Orden = `production_orders` + `lines[]`.
 */
import type { Recipe, RecipeItem } from '../../restaurant-ops/recipes/interfaces';

// ─── Fórmulas ──────────────────────────────────────────────────────────────

export type FormulaStatus = 'draft' | 'active' | 'archived';

export interface Formula extends Omit<Recipe, 'items'> {
  code?: string | null;
  version?: number | string | null;
  status: FormulaStatus;
  items?: RecipeItem[];
  /** Costo teórico por unidad (si el listado lo expone). */
  unit_cost?: number | string | null;
  total_cost?: number | string | null;
}

export interface FormulaQuery {
  page?: number;
  limit?: number;
  search?: string;
  status?: FormulaStatus;
}

export interface CreateFormulaDto {
  product_id: number;
  yield_quantity: number;
  yield_unit: string;
  waste_percent?: number;
  preparation_notes?: string;
  code?: string;
  version?: number;
  status?: FormulaStatus;
}

export type UpdateFormulaDto = Partial<Omit<CreateFormulaDto, 'product_id'>>;

export interface FormulaCostLine {
  component_product_id: number;
  name: string;
  quantity: number;
  waste_percent: number;
  effective_quantity: number;
  unit_cost: number;
  line_cost: number;
  cost_source: 'stock_level' | 'product';
}

export interface FormulaCost {
  recipe_id: number;
  yield_quantity: number;
  total_cost: number;
  unit_cost: number;
  lines: FormulaCostLine[];
}

// ─── Órdenes de producción ─────────────────────────────────────────────────

export type ManufacturingOrderStatus =
  | 'draft'
  | 'released'
  | 'in_progress'
  | 'partially_completed'
  | 'completed'
  | 'cancelled';

export type ManufacturingPriority = 'low' | 'normal' | 'high' | 'urgent';

export interface ManufacturingOrderLine {
  id: number;
  component_product_id: number;
  component_variant_id?: number | null;
  uom_id?: number | null;
  planned_qty: number | string;
  consumed_qty?: number | string | null;
  unit_cost?: number | string | null;
  total_cost?: number | string | null;
  component_product?: { id: number; name: string; sku?: string | null } | null;
  /** Algunos backends aplanan el nombre del insumo. */
  product_name?: string | null;
}

export interface ManufacturingOrder {
  id: number;
  store_id: number;
  order_number: string | null;
  product_id: number;
  recipe_id: number;
  status: ManufacturingOrderStatus;
  priority?: ManufacturingPriority | null;
  planned_qty: number | string;
  produced_qty?: number | string | null;
  due_date?: string | Date | null;
  started_at?: string | Date | null;
  produced_at?: string | Date | null;
  location_id?: number | null;
  /** QUI-1013: plant the order is made in (null: restaurant or store without plants). */
  plant_id?: number | null;
  plant?: { id: number; name: string; is_active: boolean } | null;
  batch_id?: number | null;
  notes?: string | null;
  planned_cost?: number | string | null;
  actual_cost?: number | string | null;
  unit_cost?: number | string | null;
  created_at: string | Date;
  updated_at: string | Date;
  product?: { id: number; name: string; sku?: string | null } | null;
  /** S19: sold variant this order makes (null for base products and manual orders). */
  product_variant?: { id: number; name: string } | null;
  /** S21: sale linked to the order (state decides "Volver a iniciar"); null when manual. */
  sale_order?: { id: number; order_number: string; state: string } | null;
  /** S21: true when "Volver a iniciar" applies (cancelled order, active sale, live line). */
  can_restart?: boolean;
  recipe?: {
    id: number;
    code?: string | null;
    version?: number | string | null;
    yield_unit?: string | null;
    yield_quantity?: number | string | null;
  } | null;
  lines?: ManufacturingOrderLine[];
  /** T13 (QUI-995): sale that originated this production order; null when manual. */
  order_id?: number | null;
  source?: 'manual' | 'order' | null;
}

export interface ManufacturingOrderQuery {
  page?: number;
  limit?: number;
  status?: ManufacturingOrderStatus;
  product_id?: number;
  /** QUI-1013: only the orders of this plant. */
  plant_id?: number;
  date_from?: string;
  date_to?: string;
  search?: string;
}

/** QUI-1532: engine an order runs in. `kitchen` = recipe, `plant` = formula. */
export type ProductionListSite = 'kitchen' | 'plant';

/** Row of the single list of «Órdenes de producción» (`GET orders/all`). */
export interface ProductionListOrder {
  id: number;
  site: ProductionListSite;
  order_number: string | null;
  product_id: number;
  product_variant_id?: number | null;
  status: ManufacturingOrderStatus;
  planned_qty: number | string;
  produced_qty?: number | string | null;
  due_date?: string | Date | null;
  created_at: string | Date;
  source?: 'manual' | 'order' | null;
  plant_id?: number | null;
  /** Null: the order belongs to the default plant. */
  plant?: { id: number; name: string; code?: string | null; is_active: boolean } | null;
  product?: { id: number; name: string; sku?: string | null; stock_unit?: string | null } | null;
  product_variant?: { id: number; name: string } | null;
  sale_order?: { id: number; order_number: string; state: string } | null;
  recipe?: {
    id: number;
    yield_quantity?: number | string | null;
    yield_unit?: string | null;
  } | null;
  production_recipe_state?: 'ok' | 'missing' | 'inactive';
}

/** Where an order comes from: a customer order or stock for the warehouse. */
export type ProductionOrigin = 'order' | 'stock';

export interface ProductionListQuery extends ManufacturingOrderQuery {
  origin?: ProductionOrigin;
}

export interface CreateManufacturingOrderDto {
  recipe_id: number;
  planned_qty: number;
  due_date?: string;
  location_id?: number;
  /** QUI-1013: required by the API when the store has several active plants. */
  plant_id?: number;
  priority?: ManufacturingPriority;
  notes?: string;
}

export interface UpdateManufacturingOrderDto {
  planned_qty?: number;
  due_date?: string;
  location_id?: number;
  plant_id?: number;
  priority?: ManufacturingPriority;
  notes?: string;
}

export interface CompleteManufacturingOrderDto {
  produced_qty?: number;
  location_id?: number;
  batch?: {
    batch_number?: string;
    manufacturing_date?: string;
    expiration_date?: string;
  };
}

export interface ManufacturingShortage {
  product_id: number;
  name: string;
  required: number;
  available: number;
  missing: number;
}

// ─── Planta (settings) ─────────────────────────────────────────────────────

export type ManufacturingCostMethod = 'fifo' | 'cpp';

export interface ManufacturingSettings {
  default_input_location_id: number | null;
  default_output_location_id: number | null;
  cost_method: ManufacturingCostMethod;
  lot_required: boolean;
  wip_account_id?: number | null;
}

// ─── Plantas (QUI-1013) ────────────────────────────────────────────────────

export interface ManufacturingPlantLocationRef {
  id: number;
  name: string;
  code?: string | null;
}

export interface ManufacturingPlant {
  id: number;
  store_id: number;
  name: string;
  /** QUI-1532 — short code, unique in the store (like a KDS station). */
  code?: string | null;
  input_location_id: number | null;
  output_location_id: number | null;
  manager_user_id: number | null;
  is_active: boolean;
  /**
   * Default plant of the store: produces every product without its own plant
   * (the marked one, else the first active by id). One per store.
   */
  is_default?: boolean;
  /** Alias of `is_default` kept for older clients. Only in list responses. */
  is_main?: boolean;
  input_location?: ManufacturingPlantLocationRef | null;
  output_location?: ManufacturingPlantLocationRef | null;
  manager?: { id: number; first_name: string | null; last_name: string | null } | null;
  /** Products assigned to the plant (archived ones excluded). Only in list responses. */
  product_count?: number;
  /**
   * QUI-1013 fase 2 — people with access to the plant. Whoever is assigned to
   * at least one plant only sees and works those plants; nobody assigned to a
   * plant sees every plant. Owner/admin always see every plant.
   */
  users?: ManufacturingPlantManager[];
  user_count?: number;
}

export interface ManufacturingPlantManager {
  id: number;
  first_name: string | null;
  last_name: string | null;
}

/** QUI-1532 — something the store produces and the plant that makes it. */
export interface PlantProduct {
  id: number;
  name: string;
  /** `null`: the default plant makes it. */
  production_plant_id: number | null;
}

export interface CreateManufacturingPlantDto {
  name: string;
  code?: string | null;
  input_location_id: number;
  output_location_id: number;
  manager_user_id?: number | null;
  /** QUI-1013 fase 2 — people with access to the plant. */
  user_ids?: number[];
  /** QUI-1532 — what the plant makes. */
  product_ids?: number[];
}

export interface UpdateManufacturingPlantDto {
  name?: string;
  /** `null` clears it. */
  code?: string | null;
  input_location_id?: number;
  output_location_id?: number;
  manager_user_id?: number | null;
  is_active?: boolean;
  /** QUI-1013 fase 2 — replaces the people with access (omitted: unchanged). */
  user_ids?: number[];
  /** QUI-1532 — replaces what the plant makes (omitted: unchanged). */
  product_ids?: number[];
}

// ─── Productos (selectores) ────────────────────────────────────────────────

export interface ManufacturingProductOption {
  id: number;
  name: string;
  sku?: string | null;
  description?: string | null;
  stock_unit?: string | null;
  product_type?: string | null;
  is_batch_produced?: boolean;
  cost_price?: number | string | null;
  /** Foto principal resuelta por el endpoint de productos. */
  image_url?: string | null;
  product_images?: Array<{
    id?: number;
    image_url: string;
    is_main?: boolean | null;
    alt_text?: string | null;
    sort_order?: number | null;
  }>;
}

// ─── Utilidades de presentación ────────────────────────────────────────────

export const FORMULA_STATUS_LABELS: Record<FormulaStatus, string> = {
  draft: 'Borrador',
  active: 'Activa',
  archived: 'Archivada',
};

export const ORDER_STATUS_LABELS: Record<ManufacturingOrderStatus, string> = {
  draft: 'Borrador',
  released: 'Lanzada',
  in_progress: 'En proceso',
  partially_completed: 'Parcialmente completada',
  completed: 'Completada',
  cancelled: 'Cancelada',
};

export const ORDER_PRIORITY_LABELS: Record<ManufacturingPriority, string> = {
  low: 'Baja',
  normal: 'Normal',
  high: 'Alta',
  urgent: 'Urgente',
};

/** Colores de badge por estado (valor CSS) para `TableColumn.badgeConfig.colorFn`. */
export const ORDER_STATUS_COLORS: Record<ManufacturingOrderStatus, string> = {
  draft: '#64748b',
  released: '#0284c7',
  in_progress: '#d97706',
  partially_completed: '#7c3aed',
  completed: '#16a34a',
  cancelled: '#dc2626',
};

export const FORMULA_STATUS_COLORS: Record<FormulaStatus, string> = {
  draft: '#64748b',
  active: '#16a34a',
  archived: '#dc2626',
};
