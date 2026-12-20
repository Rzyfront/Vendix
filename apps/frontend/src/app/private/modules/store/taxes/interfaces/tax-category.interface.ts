/**
 * Impuestos de venta (tax_categories) — tipos del dominio fiscal de la tienda.
 *
 * Espejo de `price-tiers/interfaces/price-tier.interface.ts` adaptado al
 * contrato real del backend (`apps/backend/src/domains/store/taxes/`).
 *
 * HALLAZGOS DE VERIFICACIÓN contra el backend (v1, no asumir lo contrario):
 *  - `TaxCategoryQueryDto` NO tiene `is_active`: solo `page`, `limit`,
 *    `search` (+ `status`, `type`, `is_inclusive`, `is_compound`,
 *    `include_inactive`, que `findAll` ignora hoy). El servicio frontend solo
 *    envía `page/limit/search`.
 *  - `tax_type_enum` = iva|inc|ica|withholding|reteiva|reteica. NO existe
 *    `exento`: "exento" en Vendix es IVA con tasa 0 (ver `DEFAULT_TAXES` en
 *    `default-taxes-form.component.ts`: `{ name: 'IVA Exento', percentage: 0 }`).
 *    Filas sin `tax_type` se tratan como `iva` (skill `vendix-tax-typing`).
 *  - `tax_categories` NO tiene columna de estado ni de tasa: la tasa vive en
 *    `tax_rates` (fracción: 0.19 = 19%), `is_compound`/`priority` también.
 *    `is_inclusive` existe en AMBAS tablas; el cálculo usa asignación ?? tasa.
 *  - `CreateTaxCategoryDto` NO acepta tasas anidadas: recibe `rate` plano
 *    (porcentaje 0–100) y el servicio crea UNA `tax_rate` (`rate/100`).
 *    `PATCH :id` solo toca `tax_categories` (NO toca `tax_rates`, y campos
 *    como `rate`/`type`/`is_compound`/`sort_order` romperían el update de
 *    Prisma porque no son columnas de la categoría). v1 = tasa única por
 *    categoría; el modal edita la primera tasa solo en creación.
 */

/** Clasificación fiscal. Espeja `TaxFiscalType` del backend y `tax_type_enum`. */
export type TaxFiscalType =
  | 'iva'
  | 'inc'
  | 'ica'
  | 'withholding'
  | 'reteiva'
  | 'reteica';

/** Método de cálculo exigido por `CreateTaxCategoryDto.type` (sin default). */
export type TaxCalcType = 'percentage' | 'fixed';

/** Fila de `tax_rates` tal como la devuelve `GET /store/taxes` (include). */
export interface TaxRate {
  id: number;
  tax_category_id: number;
  store_id?: number | null;
  name: string;
  /** Fracción (0.19 = 19%). La UI siempre muestra porcentaje (×100). */
  rate: number | string;
  is_compound?: boolean | null;
  priority?: number | null;
  is_inclusive?: boolean | null;
}

/** Fila de `tax_categories` con sus tasas (`include: { tax_rates: true }`). */
export interface TaxCategory {
  id: number;
  store_id?: number | null;
  organization_id?: number | null;
  name: string;
  description?: string | null;
  /** `null`/ausente = IVA (convención `vendix-tax-typing`). */
  tax_type?: TaxFiscalType | null;
  is_inclusive?: boolean | null;
  tax_rates?: TaxRate[];
  /**
   * v1: el backend NO tiene columna de estado en `tax_categories`
   * (`TaxCategoryQueryDto.status` existe pero `findAll` lo ignora y `update`
   * lo rechazaría). Se declara opcional para cuando el backend lo agregue;
   * `taxIsActive()` defaultea a `true`.
   */
  is_active?: boolean;
  /** Fecha de archivo; `null` = activa (FQ5 RQ5.8). */
  archived_at?: string | null;
}

export interface CreateTaxCategoryDto {
  name: string;
  description?: string;
  /** Requerido por el backend (sin default). v1 siempre `percentage`. */
  type: TaxCalcType;
  tax_type?: TaxFiscalType;
  /** Porcentaje en UI (19 = 19%). El backend lo guarda como fracción (/100). */
  rate: number;
  is_inclusive?: boolean;
  is_compound?: boolean;
  sort_order?: number;
  /** Organization panel under fiscal_scope STORE: the store that owns the category. */
  store_id?: number;
}

/**
 * Campos de `PATCH /store/taxes/:id`. El backend reparte cada campo a su tabla
 * (`tax_categories` o `tax_rates`); `type` no se envía.
 */
export interface UpdateTaxCategoryDto {
  name?: string;
  description?: string;
  tax_type?: TaxFiscalType;
  is_inclusive?: boolean;
  /** Porcentaje en UI (19 = 19%); el backend lo guarda en `tax_rates` como fracción. */
  rate?: number;
}

/** KPIs de `GET /store/taxes/stats`: cuentan todas las categorías, no la página. */
export interface TaxCategoryStats {
  total: number;
  active: number;
  iva: number;
  inc: number;
  exempt: number;
  inclusive: number;
}

/** Query soportada de verdad por `findAll` (page/limit/search). */
export interface TaxCategoryQuery {
  page?: number;
  limit?: number;
  search?: string;
  /** `inactive` = archivadas (FQ5 RQ5.8); por defecto el backend trae activas. */
  status?: 'active' | 'inactive';
  /** Organization panel under fiscal_scope STORE: the store whose taxes to read (F6). */
  store_id?: number;
}

export const TAX_FISCAL_TYPE_LABELS: Record<TaxFiscalType, string> = {
  iva: 'IVA',
  inc: 'INC (Impoconsumo)',
  ica: 'ICA',
  withholding: 'Retención',
  reteiva: 'ReteIVA',
  reteica: 'ReteICA',
};

/**
 * A3 (impuestos-venta): las retenciones NO son impuestos de venta. Sus
 * conceptos viven en Contabilidad → Retenciones y declaraciones y el backend
 * rechaza crear o cambiar una categoría a estos tipos. Las etiquetas se
 * conservan solo para mostrar una categoría legada.
 */
export const WITHHOLDING_FISCAL_TYPES: readonly TaxFiscalType[] = [
  'withholding',
  'reteiva',
  'reteica',
];

/**
 * C3 (Parte C): el ICA tampoco es un impuesto de venta (lo paga el negocio, no
 * se cobra en el precio). Su tarifa vive en Contabilidad → Retenciones y
 * declaraciones › Tarifas ICA. El backend rechaza crear o cambiar a `ica`
 * (`TAX_ICA_NOT_SALES_TAX_001`).
 */
export const SALES_TAX_FISCAL_TYPES: readonly TaxFiscalType[] = ['iva', 'inc'];

/** Tipos que ya no son impuestos de venta: retenciones + ICA (legados de solo lectura). */
export const NON_SALES_FISCAL_TYPES: readonly TaxFiscalType[] = [
  ...WITHHOLDING_FISCAL_TYPES,
  'ica',
];

export function isNonSalesFiscalType(
  taxType: TaxFiscalType | string | null | undefined,
): boolean {
  return !!taxType && (NON_SALES_FISCAL_TYPES as readonly string[]).includes(taxType);
}

export function isWithholdingFiscalType(
  taxType: TaxFiscalType | string | null | undefined,
): boolean {
  return !!taxType && (WITHHOLDING_FISCAL_TYPES as readonly string[]).includes(taxType);
}

/** Opciones del selector «Tipo fiscal»: solo impuestos de venta. */
export const TAX_FISCAL_TYPE_OPTIONS: { value: TaxFiscalType; label: string }[] =
  SALES_TAX_FISCAL_TYPES.map((value) => ({
    value,
    label: TAX_FISCAL_TYPE_LABELS[value],
  }));

/** Ruta del menú donde se configuran las retenciones. */
export const WITHHOLDINGS_ROUTE = '/admin/accounting/taxes';

/** Ruta de Contabilidad › Retenciones y declaraciones › Tarifas ICA. */
export const ICA_RATES_ROUTE = '/admin/accounting/taxes/ica';

/** Etiqueta fiscal con fallback a IVA cuando la fila viene sin tipo. */
export function taxFiscalLabel(taxType: TaxFiscalType | string | null | undefined): string {
  if (taxType && taxType in TAX_FISCAL_TYPE_LABELS) {
    return TAX_FISCAL_TYPE_LABELS[taxType as TaxFiscalType];
  }
  return TAX_FISCAL_TYPE_LABELS.iva;
}

/** Primera tasa de la categoría (v1: tasa única por categoría). */
export function taxFirstRate(category: TaxCategory): TaxRate | undefined {
  return category.tax_rates?.[0];
}

/** Tasa en porcentaje UI (19 = 19%) o `null` si no hay tasas. */
export function taxRatePercent(category: TaxCategory): number | null {
  const first = taxFirstRate(category);
  if (!first) return null;
  const fraction = Number(first.rate);
  if (!Number.isFinite(fraction)) return null;
  return Math.round(fraction * 10000) / 100;
}

/**
 * `true` = precio ya trae el impuesto dentro. Misma precedencia que el POS
 * (`catalogInclusiveDefault`): gana la categoría, luego la tasa.
 */
export function taxIsInclusive(category: TaxCategory): boolean {
  return (
    category.is_inclusive ?? taxFirstRate(category)?.is_inclusive ?? false
  );
}

/** Activa = no archivada (`archived_at` NULL; FQ5 RQ5.8). */
export function taxIsActive(category: TaxCategory): boolean {
  return !category.archived_at && category.is_active !== false;
}

/** "Exento" = tasa 0 (no existe `tax_type` exento en el backend). */
export function taxIsExempt(category: TaxCategory): boolean {
  return taxRatePercent(category) === 0;
}
