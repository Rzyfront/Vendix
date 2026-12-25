import type { BulkProductType } from '../services/product-type-cell.util';

export interface BulkValidationMessage {
  code: string;
  message: string;
  field?: string;
}

/**
 * Variante parseada de una fila con `SKU Padre`, colgada de su producto padre.
 * `price` null = hereda el precio del padre.
 */
export class BulkVariantAnalysisItemDto {
  row_number: number;
  sku: string;
  name: string;
  attributes: Record<string, string>;
  price: number | null;
  action: 'create' | 'update';
  status: 'ready' | 'warning' | 'error';
  warnings: (string | BulkValidationMessage)[];
  errors: (string | BulkValidationMessage)[];
}

export class BulkProductAnalysisItemDto {
  row_number: number;
  name: string;
  sku: string;
  barcode?: string;
  scale_code?: number;
  /** Tipo con el que quedará el producto; null = el archivo trae uno desconocido. */
  product_type: BulkProductType | null;
  /** Tipo actual del producto existente, solo si esta carga lo cambia. */
  previous_product_type?: BulkProductType;
  base_price: number;
  cost_price: number;
  stock_quantity: number;
  track_inventory?: boolean;
  brand_name?: string;
  brand_will_create: boolean;
  category_names?: string[];
  categories_will_create: string[];
  warehouse_code?: string;
  warehouse_name?: string;
  available_for_ecommerce?: boolean;
  is_featured?: boolean;
  allow_pos_price_override?: boolean;
  has_multiple_price_tiers?: boolean;
  action: 'create' | 'update';
  existing_product_id?: number;
  status: 'ready' | 'warning' | 'error';
  warnings: (string | BulkValidationMessage)[];
  errors: (string | BulkValidationMessage)[];
  service_duration_minutes?: number;
  service_duration_unit?: string;
  service_modality?: string;
  service_pricing_type?: string;
  requires_booking?: boolean;
  booking_mode?: string;
  buffer_minutes?: number;
  is_recurring?: boolean;
  is_consultation?: boolean;
  send_preconsultation?: boolean;
  consultation_template_id?: number;
  preconsultation_template_id?: number;
  min_stock_level?: number;
  max_stock_level?: number;
  reorder_point?: number;
  reorder_quantity?: number;
  requires_serial_numbers?: boolean;
  requires_batch_tracking?: boolean;
  pricing_type?: string;
  modified_fields?: string[];
  nulled_fields?: string[];
  variants?: BulkVariantAnalysisItemDto[];
}

export class BulkInitialLoadSummaryDto {
  /** Filas físicas sin variantes con "Cantidad Inicial" válida (>= 0). */
  rows_with_quantity: number;
  /** Suma de unidades de esas filas. */
  total_units: number;
  /** true cuando rows_with_quantity > 0: el commit exige `initial_load_ack`. */
  requires_ack: boolean;
}

export class BulkProductAnalysisResultDto {
  session_id: string;
  total_products: number;
  total_variants: number;
  ready: number;
  with_warnings: number;
  with_errors: number;
  /** Filas por tipo (las de tipo desconocido no cuentan). */
  type_summary: Record<BulkProductType, number>;
  products: BulkProductAnalysisItemDto[];
  initial_load: BulkInitialLoadSummaryDto;
}
