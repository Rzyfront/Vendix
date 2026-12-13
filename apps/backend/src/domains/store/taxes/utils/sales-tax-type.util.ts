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

/** Message for a PATCH on a legacy withholding category that is not a conversion. */
export const LEGACY_WITHHOLDING_FROZEN_MESSAGE =
  'Esta retención antigua no se puede editar como impuesto de venta. Conviértela a IVA, INC o ICA indicando la tarifa, o configura las retenciones en Contabilidad → Retenciones y declaraciones.';

/**
 * H3: a legacy withholding category (hidden, kept untouched in the DB) is
 * frozen for `update`. The only accepted PATCH is an explicit conversion to a
 * sales type (iva/inc/ica) that carries its `rate`, so the old withholding
 * percentage is never kept under a sales type. Archive/restore are separate
 * endpoints and stay allowed. Shared by the store and organization services
 * (Vex `update_tax_category` goes through the store one).
 */
export function assertLegacyWithholdingUpdate(
  currentTaxType: string | null | undefined,
  dto: { tax_type?: string | null; rate?: number | null },
): void {
  if (!isWithholdingTaxType(currentTaxType)) return;
  const convertsToSalesTax =
    !!dto.tax_type && !isWithholdingTaxType(dto.tax_type);
  const hasRate = dto.rate !== undefined && dto.rate !== null;
  if (convertsToSalesTax && hasRate) return;
  throw new VendixHttpException(
    ErrorCodes.TAX_WITHHOLDING_NOT_SALES_TAX_001,
    LEGACY_WITHHOLDING_FROZEN_MESSAGE,
  );
}

/**
 * Withholding values of the Prisma enum, typed without a cast. Mirrors
 * `WITHHOLDING_TAX_TYPES` (product-tax-combination.util), which is `string[]`.
 */
const WITHHOLDING_TAX_TYPE_ENUMS: tax_type_enum[] = [
  'withholding',
  'reteiva',
  'reteica',
];

/**
 * Message for a name clash with a hidden legacy withholding category: the DB
 * forbids two categories with the same name in a scope, and the legacy row is
 * no longer listed, so the user must pick another name. Shared by the store and
 * organization taxes services.
 */
export const LEGACY_WITHHOLDING_NAME_CONFLICT_MESSAGE =
  'Ya existe una retención antigua con ese nombre. Usa otro nombre para el impuesto de venta.';

/**
 * Name clash with a sales tax category of the same scope (unique index on the
 * name). Shared by the store and organization services so both answer the same
 * 409 text.
 */
export const SALES_TAX_NAME_CONFLICT_MESSAGE =
  'Ya existe una categoría con ese nombre. Usa otro nombre para el impuesto de venta.';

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
      { tax_type: { notIn: WITHHOLDING_TAX_TYPE_ENUMS } },
    ],
  };
}
