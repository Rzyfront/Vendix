import { Prisma, tax_type_enum } from '@prisma/client';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { WITHHOLDING_TAX_TYPES } from '../../products/services/product-tax-combination.util';

/**
 * «Impuestos de venta» (tax_categories) only holds taxes that are charged on a
 * sale: IVA and INC (ICA is paid by the business, see below). Withholdings (withholding/reteiva/reteica) are NOT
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
 * C3 (Parte C): ICA is not charged in the price (the business pays it), so it
 * is hidden from «Impuestos de venta» exactly like the legacy withholdings.
 * Existing `ica` rows stay untouched in the database (no migration).
 * `WITHHOLDING_TAX_TYPES` is NOT extended: the product combiner uses it to
 * reject withholding assignments with its own message.
 */
export const NON_SALES_TAX_TYPES: string[] = [...WITHHOLDING_TAX_TYPES, 'ica'];

/** Withholding or ICA: not a sales tax, hidden and not creatable. */
export function isNonSalesTaxType(
  taxType: string | null | undefined,
): boolean {
  return !!taxType && NON_SALES_TAX_TYPES.includes(taxType);
}

/**
 * Rejects creating a category of a withholding/ICA type, or changing an
 * existing one to it. `currentTaxType` is the persisted type on update:
 * keeping the same type of a legacy row (a no-op) is not «changing to» it.
 * ICA answers `TAX_ICA_NOT_SALES_TAX_001`; withholdings keep their own code.
 */
export function assertSalesTaxType(
  taxType: string | null | undefined,
  currentTaxType?: string | null,
): void {
  if (!isNonSalesTaxType(taxType)) return;
  if (currentTaxType !== undefined && currentTaxType === taxType) return;
  throw new VendixHttpException(
    taxType === 'ica'
      ? ErrorCodes.TAX_ICA_NOT_SALES_TAX_001
      : ErrorCodes.TAX_WITHHOLDING_NOT_SALES_TAX_001,
  );
}

/** Message for a PATCH on a legacy withholding category that is not a conversion. */
export const LEGACY_WITHHOLDING_FROZEN_MESSAGE =
  'Esta retención antigua no se puede editar como impuesto de venta. Conviértela a IVA o INC indicando la tarifa, o configura las retenciones en Contabilidad → Retenciones y declaraciones.';

/** Message for a PATCH on a legacy ICA category that is not a conversion. */
export const LEGACY_ICA_FROZEN_MESSAGE =
  'Este ICA antiguo no se puede editar como impuesto de venta. Conviértelo a IVA o INC indicando la tarifa nueva. El ICA lo paga el negocio: consulta tu tarifa en Retenciones y declaraciones → Tarifas ICA.';

/**
 * H3 (Parte A) + H2 (Parte C, C3): a legacy non-sales category (withholding or
 * ICA, hidden and kept untouched in the DB) is frozen for `update`. The only
 * accepted PATCH is an explicit conversion to a sales type (iva/inc) that
 * carries its `rate`, so the old withholding/ICA percentage is never kept
 * under a sales type. Renaming or re-rating it without converting is rejected.
 * ICA answers `TAX_ICA_NOT_SALES_TAX_001`; withholdings keep their own code.
 * Archive/restore are separate endpoints and stay allowed. Shared by the store
 * and organization services (Vex `update_tax_category` goes through the store
 * one).
 */
export function assertLegacyWithholdingUpdate(
  currentTaxType: string | null | undefined,
  dto: { tax_type?: string | null; rate?: number | null },
): void {
  if (!isNonSalesTaxType(currentTaxType)) return;
  // C3: ICA is no longer a valid conversion target (it is not a sales tax).
  const convertsToSalesTax = !!dto.tax_type && !isNonSalesTaxType(dto.tax_type);
  const hasRate = dto.rate !== undefined && dto.rate !== null;
  if (convertsToSalesTax && hasRate) return;
  if (currentTaxType === 'ica') {
    throw new VendixHttpException(
      ErrorCodes.TAX_ICA_NOT_SALES_TAX_001,
      LEGACY_ICA_FROZEN_MESSAGE,
    );
  }
  throw new VendixHttpException(
    ErrorCodes.TAX_WITHHOLDING_NOT_SALES_TAX_001,
    LEGACY_WITHHOLDING_FROZEN_MESSAGE,
  );
}

/**
 * Withholding + ICA values of the Prisma enum, typed without a cast. Mirrors
 * `NON_SALES_TAX_TYPES` (product-tax-combination.util), which is `string[]`.
 */
const NON_SALES_TAX_TYPE_ENUMS: tax_type_enum[] = [
  'withholding',
  'reteiva',
  'reteica',
  'ica',
];

/**
 * Message for a name clash with a hidden legacy withholding category: the DB
 * forbids two categories with the same name in a scope, and the legacy row is
 * no longer listed, so the user must pick another name. Shared by the store and
 * organization taxes services.
 */
export const LEGACY_WITHHOLDING_NAME_CONFLICT_MESSAGE =
  'Ya existe una retención o un ICA antiguo con ese nombre. Usa otro nombre para el impuesto de venta.';

/**
 * Name clash with a sales tax category of the same scope (unique index on the
 * name). Shared by the store and organization services so both answer the same
 * 409 text.
 */
export const SALES_TAX_NAME_CONFLICT_MESSAGE =
  'Ya existe una categoría con ese nombre. Usa otro nombre para el impuesto de venta.';

/**
 * Prisma filter that keeps sales taxes only (no withholdings, no ICA). Untyped rows mean IVA, and SQL
 * `NOT IN` drops NULLs, so they are kept explicitly.
 */
export function salesTaxTypeWhere(): {
  OR: Prisma.tax_categoriesWhereInput[];
} {
  return {
    OR: [
      { tax_type: null },
      { tax_type: { notIn: NON_SALES_TAX_TYPE_ENUMS } },
    ],
  };
}
