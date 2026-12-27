import type { ProductTaxState } from '../services/product-tax-change.util';
import type { TaxConfidence } from './product-tax-match.util';

/** Máximo de productos por aprobación o por página de revisión. */
export const TAX_REVIEW_MAX_PRODUCTS = 100;
/** Ventana de ventas que se cuenta como «ya vendido con el impuesto anterior». */
export const TAX_REVIEW_SALES_DAYS = 90;

/** La duda de una tienda que no puede cobrar IVA. */
export const NOT_VAT_RESPONSIBLE =
  'Tu tienda no figura como responsable de IVA, así que no puede cobrarlo.';

/** La única duda que es del negocio entero y no de cada producto. */
export const franchiseQuestion = (tax: string | null) =>
  `¿Tu negocio opera bajo franquicia? Si es así, la comida y la bebida que preparas llevan ${tax ? `«${tax}»` : 'IVA'} y no impuesto al consumo.`;

export type TaxReviewStatus =
  /** Ya tiene el impuesto que indica la tabla. */
  | 'correcto'
  | 'sin_impuesto'
  | 'no_corresponde'
  /** Excluido (no causa IVA) y exento (IVA 0 %) confundidos entre sí. */
  | 'excluido_vs_exento'
  /** La tabla no alcanza para saberlo solo por el nombre. */
  | 'sin_sugerencia';

/** Categoría de impuestos de la tienda, con lo necesario para elegirla. */
export interface StoreTaxCategory {
  id: number;
  store_id: number | null;
  name: string;
  tax_type: string | null;
  is_inclusive: boolean | null;
  archived_at: Date | null;
  tax_rates: Array<{
    rate: unknown;
    store_id: number | null;
    is_inclusive: boolean | null;
  }>;
}

/** Impuesto que quedará en el producto. */
export type TaxTarget =
  | { kind: 'excluded' }
  | { kind: 'none' }
  | { kind: 'tax'; category: StoreTaxCategory };

export interface TaxPriceEffect {
  before: number;
  after: number;
  changes: boolean;
  /** Frase lista: «El precio final no cambia». */
  text: string;
}

export interface ProductTaxChange {
  product_id: number;
  name: string;
  sku: string | null;
  before: ProductTaxState;
  after: ProductTaxState;
  /** Textos cortos del antes y el después. */
  from: string;
  to: string;
  price: TaxPriceEffect;
  /** `true` si no hay nada que escribir. */
  unchanged: boolean;
}

export interface TaxProposalInput {
  product_id: number;
  fiscal_category_code: string;
  confidence?: TaxConfidence;
  reason?: string | null;
  /** La persona confirmó la categoría y su condición para estos productos. */
  condition_ok?: boolean;
  /** La persona respondió que su negocio NO opera bajo franquicia. */
  not_franchise?: boolean;
}

export interface TaxReviewInput {
  product_ids?: number[];
  search?: string;
  /** Varias palabras («queso», «leche») en el nombre o la categoría. */
  search_terms?: string[];
  /** Solo los que no tienen impuesto ni están marcados como excluidos. */
  only_without_tax?: boolean;
  after_id?: number;
  limit?: number;
  proposals?: TaxProposalInput[];
}

export interface TaxReviewResult {
  official_table_empty: boolean;
  total: number;
  reviewed: number;
  /** Con valor: quedan productos; se sigue con `after_id`. */
  next_after_id: number | null;
  /** La pregunta del negocio, con el impuesto que da la tabla a la franquicia. */
  franchise_question: string;
  items: ProductTaxReviewItem[];
}

export interface TaxHistoryBatch {
  batch_id: string | null;
  via: string;
  approved_by: string | null;
  created_at: Date | null;
  reason: string | null;
  products: number;
  reverted: boolean;
  items: Array<{ product_id: number; name: string; from: string; to: string }>;
}

export interface ProductTaxReviewItem {
  product_id: number;
  name: string;
  product_type: string;
  status: TaxReviewStatus;
  current: string;
  suggestion: {
    code: string;
    category: string;
    tax: string;
    treatment: string;
    source: string | null;
    condition: string | null;
  } | null;
  confidence: TaxConfidence | null;
  reason: string;
  /** Con valor: no se cambia y va para el contador (o para la persona). */
  doubt: string | null;
  /** Quién resuelve la duda: el contador, o la persona desde su tienda. */
  doubt_for: 'contador' | 'tienda' | null;
  /**
   * Falta saber si el negocio opera bajo franquicia: una sola respuesta sirve
   * para toda la carta (platos, cafetería y bar).
   */
  asks_business: boolean;
  /** La duda es de este producto, aunque además falte la del negocio. */
  asks_product: boolean;
  /** La persona ya confirmó la categoría y su condición legal. */
  condition_ok: boolean;
  /** La persona ya respondió que su negocio no es una franquicia. */
  not_franchise: boolean;
  /**
   * Cobra IVA en una tienda que no figura como responsable: la venta se
   * rechaza aunque el impuesto sea el que dice la tabla.
   */
  vat_not_allowed: boolean;
  /** El cambio le baja o le quita el impuesto que cobra hoy. */
  lowers: boolean;
  /** Palabras del nombre que la tabla no explica: «chocolatada». */
  name_extra: string[];
  /** Listo para aprobarse. */
  change: ProductTaxChange | null;
  /** Ventas recientes con el impuesto que tiene hoy. */
  recent_sales: number;
}

export interface TaxApplyItemResult {
  product_id: number;
  name: string;
  status: 'applied' | 'unchanged' | 'skipped' | 'error';
  message?: string;
}

export interface TaxApplyResult {
  batch_id: string;
  applied: number;
  unchanged: number;
  failed: number;
  results: TaxApplyItemResult[];
}
