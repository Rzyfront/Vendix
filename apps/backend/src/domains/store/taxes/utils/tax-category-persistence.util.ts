import type { UpdateTaxCategoryDto } from '../dto';

/**
 * Shared persistence mapping for tax categories (store + organization).
 *
 * `is_inclusive` lives on BOTH `tax_categories` (default for new product
 * assignments) and `tax_rates` (what the product picker and the tables read),
 * so every write must keep the two in sync. `rate` arrives as a percentage
 * (19 = 19 %) and is stored as a fraction.
 */
export function buildCategoryUpdateData(dto: UpdateTaxCategoryDto) {
  const data: {
    name?: string;
    description?: string;
    tax_type?: string;
    is_inclusive?: boolean;
  } = {};
  if (dto.name !== undefined) data.name = dto.name;
  if (dto.description !== undefined) data.description = dto.description;
  if (dto.tax_type !== undefined) data.tax_type = dto.tax_type;
  if (dto.is_inclusive !== undefined) data.is_inclusive = dto.is_inclusive;
  return data;
}

export function buildRateUpdateData(dto: UpdateTaxCategoryDto) {
  const data: {
    name?: string;
    rate?: number;
    is_compound?: boolean;
    priority?: number;
    is_inclusive?: boolean;
  } = {};
  if (dto.name !== undefined) data.name = dto.name;
  if (dto.rate !== undefined) data.rate = Number(dto.rate) / 100;
  if (dto.is_compound !== undefined) data.is_compound = dto.is_compound;
  if (dto.sort_order !== undefined) data.priority = dto.sort_order;
  if (dto.is_inclusive !== undefined) data.is_inclusive = dto.is_inclusive;
  return data;
}

export interface TaxCategoryStats {
  total: number;
  active: number;
  iva: number;
  inc: number;
  exempt: number;
  inclusive: number;
}

interface StatsCategoryLike {
  tax_type?: string | null;
  is_inclusive?: boolean | null;
  archived_at?: Date | null;
  tax_rates?: Array<{ rate: unknown; is_inclusive?: boolean | null }> | null;
}

/** KPI counts over ALL categories (not the current page). Category flag wins, then rate (as the POS). */
export function computeTaxStats(categories: StatsCategoryLike[]): TaxCategoryStats {
  const stats: TaxCategoryStats = {
    total: categories.length,
    // `archived_at` NULL = active (FQ5 RQ5.8: «Archivar» no borra).
    active: categories.filter((category) => !category.archived_at).length,
    iva: 0,
    inc: 0,
    exempt: 0,
    inclusive: 0,
  };
  for (const category of categories) {
    const type = category.tax_type ?? 'iva';
    if (type === 'iva') stats.iva++;
    if (type === 'inc') stats.inc++;
    const first = category.tax_rates?.[0];
    if (first && Number(first.rate) === 0) stats.exempt++;
    // Same precedence as the POS (`catalogInclusiveDefault`): category first.
    if (category.is_inclusive ?? first?.is_inclusive ?? false) stats.inclusive++;
  }
  return stats;
}

/**
 * FQ5 (RQ5.8): list filter by archive state. `status=inactive` lists the
 * archived categories; anything else (default) lists only the active ones, so
 * archived categories never reach the product/POS selectors.
 */
export function archiveFilter(status?: string): { archived_at: null | { not: null } } {
  return status === 'inactive'
    ? { archived_at: { not: null } }
    : { archived_at: null };
}
