/** Código que devuelve el backend; la columna «Tipo» solo se interpreta allá. */
export type BulkProductType = 'physical' | 'prepared' | 'service';

export interface BulkValidationMessage {
  code: string;
  message: string;
  field?: string;
}

export interface BulkVariantAnalysisItem {
  row_number: number;
  sku: string;
  name: string;
  /** Ej. { Color: 'Negro', Talla: 'L' } */
  attributes: Record<string, string>;
  /** null = hereda el precio del producto padre. */
  price: number | null;
  action: 'create' | 'update';
  status: 'ready' | 'warning' | 'error';
  warnings: BulkValidationMessage[];
  errors: BulkValidationMessage[];
}

export interface BulkProductAnalysisItem {
  row_number: number;
  name: string;
  sku: string;
  barcode?: string;
  /** null = el archivo trae un tipo desconocido (la fila va con error). */
  product_type: BulkProductType | null;
  /** Tipo actual del producto, solo si la carga lo cambia. */
  previous_product_type?: BulkProductType;
  base_price: number;
  cost_price: number;
  stock_quantity: number;
  brand_name?: string;
  brand_will_create: boolean;
  category_names?: string[];
  categories_will_create: string[];
  warehouse_code?: string;
  warehouse_name?: string;
  track_inventory?: boolean;
  available_for_ecommerce?: boolean;
  is_featured?: boolean;
  allow_pos_price_override?: boolean;
  has_multiple_price_tiers?: boolean;
  service_duration_minutes?: number;
  service_duration_unit?: string | null;
  service_modality?: string;
  service_pricing_type?: string;
  requires_booking?: boolean;
  is_consultation?: boolean;
  send_preconsultation?: boolean;
  consultation_template_id?: number;
  preconsultation_template_id?: number;
  action: 'create' | 'update';
  status: 'ready' | 'warning' | 'error';
  warnings: (string | BulkValidationMessage)[];
  errors: (string | BulkValidationMessage)[];
  modified_fields?: string[];
  nulled_fields?: string[];
  variants?: BulkVariantAnalysisItem[];
}

export interface BulkProductAnalysisResult {
  session_id: string;
  total_products: number;
  total_variants?: number;
  ready: number;
  with_warnings: number;
  with_errors: number;
  type_summary?: Record<BulkProductType, number>;
  products: BulkProductAnalysisItem[];
  /** Presente cuando el archivo trae cantidades iniciales de inventario. */
  initial_load?: {
    rows_with_quantity: number;
    total_units: number;
    requires_ack: boolean;
  };
}

export interface BulkProductUploadItemResult {
  product_name?: string;
  sku?: string;
  barcode?: string;
  /** Fila real del archivo (absoluta, la calcula el backend). */
  row_number?: number;
  action?: 'create' | 'update';
  product: any;
  status: 'success' | 'error' | 'skipped';
  message: string;
}

export interface BulkProductUploadResult {
  success: boolean;
  total_processed: number;
  successful: number;
  failed: number;
  skipped: number;
  results: BulkProductUploadItemResult[];
}
