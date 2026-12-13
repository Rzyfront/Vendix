import { Prisma, tax_type_enum } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { WITHHOLDING_TAX_TYPES } from '../../products/services/product-tax-combination.util';

/**
 * «Impuestos de venta» (tax_categories) only holds taxes that are charged on a
 * sale: IVA, INC and ICA. Withholdings (withholding/reteiva/reteica) are NOT
 * sales taxes: products cannot carry them (`product-tax-combination.util`) and
 * `WithholdingResolverService` reads only `withholding_concepts`, so a category
 * of that type is a dead end. They are configured in Contabilidad →
 * Retenciones y declaraciones.
 *
 * Legacy rows (e.g. the old seeded «Retención en la Fuente 2.5%») are kept
 * untouched in the database: they simply stop being listed/offered.
 */
export function isWithholdingTaxType(
  taxType: string | null | undefined,
): boolean {
  return !!taxType && WITHHOLDING_TAX_TYPES.includes(taxType);
}

/**
 * Rejects creating a category of a withholding type, or changing an existing
 * one to it. `currentTaxType` is the persisted type on update: keeping the
 * same type of a legacy row (a no-op) is not «changing to» it.
 */
export function assertSalesTaxType(
  taxType: string | null | undefined,
  currentTaxType?: string | null,
): void {
  if (!isWithholdingTaxType(taxType)) return;
  if (currentTaxType !== undefined && currentTaxType === taxType) return;
  throw new VendixHttpException(ErrorCodes.TAX_WITHHOLDING_NOT_SALES_TAX_001);
}

/**
 * Prisma filter that keeps sales taxes only. Untyped rows mean IVA, and SQL
 * `NOT IN` drops NULLs, so they are kept explicitly.
 */
export function salesTaxTypeWhere(): {
  OR: Prisma.tax_categoriesWhereInput[];
} {
  return {
    OR: [
      { tax_type: null },
      { tax_type: { notIn: WITHHOLDING_TAX_TYPES as tax_type_enum[] } },
    ],
  };
}
