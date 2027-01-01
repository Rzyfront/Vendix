import { RequestContextService } from '@common/context/request-context.service';
import { effectiveTaxType } from '../../products/services/product-tax-combination.util';
import {
  PRODUCT_TAX_CHANGE_ACTION,
  productTaxStateJson,
  sameProductTaxState,
  type ProductTaxChangeVia,
  type ProductTaxState,
} from '../../products/services/product-tax-change.util';
import { TAX_APPROVE_PERMISSION, canApproveTaxesInContext } from '../../products/tax-review/product-tax-approval';
import type { ImportApplyPageCtx } from '../apply/import-apply.types';
import type { ApplyCtx } from '../contracts/import-target-handler.types';
import type { ImportRowIssue } from '../contracts/imports-contract';

/**
 * The tax of a product the store already has (T37.5): an import changes it
 * only when the PERSON who confirms the load may approve taxes, and leaves the
 * same record as the form, the Excel and Vex (`PRODUCT_TAX_CHANGE_ACTION`).
 */

type Tx = ApplyCtx['tx'];

export const TAX_FIELD = 'tax_category_names';

export const TAX_NOT_APPROVED: ImportRowIssue = {
  field: TAX_FIELD,
  code: 'tax_not_approved',
  message: 'El impuesto no cambió: lo aprueba el dueño o el contador',
  // Only the download shows it; «Revisar» says it to who may approve it (`taxIssueForReader`).
  suggestion: 'Si ya puedes aprobar impuestos, vuelve a subir la fila y revísala de nuevo',
  severity: 'warning',
};

/** «Excluido de IVA» as one more tax of the before and after. */
export const IVA_EXCLUDED_LABEL = 'Excluido de IVA';

/**
 * The notice for somebody who may approve taxes and opens a row reviewed
 * without that permission: the load never changes that tax on its own.
 */
export const TAX_REVIEWED_WITHOUT_APPROVER =
  'El impuesto no cambió: quien revisó o cargó esta fila no tenía permiso para aprobarlo. Tú sí puedes: sube solo estas filas en una importación nueva y el impuesto cambiará';

/** An issue of the row as the person who opens «Revisar» reads it. */
export const taxIssueForReader = <T extends { code: string; message: string }>(issue: T): T =>
  issue.code === TAX_NOT_APPROVED.code && canApproveTaxesInContext() ? { ...issue, message: TAX_REVIEWED_WITHOUT_APPROVER } : issue;

export const saysTaxNotApproved = (issues: readonly { code?: unknown }[] | null | undefined): boolean =>
  !!issues?.some((issue) => issue.code === TAX_NOT_APPROVED.code);

/** What the row of a variant says of its product (brand, categories, taxes), which stays as it is. */
export const VARIANT_PRODUCT_DATA_KEPT = 'variant_product_data_kept';

/** The row asks for something that stays as it is: it does not say «lo mismo que ya tienes». */
export const saysDataKept = (issues: readonly { code?: unknown }[] | null | undefined): boolean =>
  saysTaxNotApproved(issues) || !!issues?.some((issue) => issue.code === VARIANT_PRODUCT_DATA_KEPT);

/**
 * May this load change the tax of the row? `granted` is what the person may do
 * NOW; the context of the job is an older copy, so without `granted` nobody
 * can tell and the tax stays. A row whose preview said it would not change
 * keeps it too: nothing changes that the person did not see.
 */
export function loadChangesTaxes(
  ctx: ApplyCtx & Partial<Pick<ImportApplyPageCtx, 'options'>>,
  row: { issues?: readonly { code?: unknown }[] | null },
): boolean {
  const granted = ctx.options?.granted;
  return (granted === 'all' || !!granted?.includes(TAX_APPROVE_PERMISSION)) && !saysTaxNotApproved(row.issues);
}

/** `true` when one of these taxes is an IVA: with it a product is no longer excluded. */
export const bringsIva = (taxes: readonly { tax_type?: string | null }[]): boolean =>
  taxes.some((tax) => effectiveTaxType(tax.tax_type) === 'iva');

/** The record of a tax change, in the transaction that changes it. Nothing when it did not change. */
export async function recordProductTaxChange(
  tx: Tx,
  product: { id: number; name: string; store_id: number },
  before: ProductTaxState,
  after: ProductTaxState,
  change: { via: ProductTaxChangeVia; batch_id: string; reverts_batch_id?: string },
): Promise<void> {
  if (sameProductTaxState(before, after)) return;
  const context = RequestContextService.getContext();
  await tx.audit_logs.create({
    data: {
      user_id: context?.user_id ?? null,
      store_id: product.store_id,
      organization_id: context?.organization_id ?? null,
      action: PRODUCT_TAX_CHANGE_ACTION,
      resource: 'products',
      resource_id: product.id,
      request_id: RequestContextService.getRequestId() ?? null,
      old_values: productTaxStateJson(before),
      new_values: productTaxStateJson(after),
      metadata: {
        via: change.via,
        batch_id: change.batch_id,
        reason: null,
        ...(change.reverts_batch_id ? { reverts_batch_id: change.reverts_batch_id } : {}),
        product_name: product.name,
      },
    },
  });
}

/** What decides the tax of a product now, read in `tx`. */
export async function readProductTaxState(tx: Tx, storeId: number, id: number): Promise<(ProductTaxState & { name: string }) | null> {
  const found = await tx.products.findFirst({
    where: { id, store_id: storeId },
    select: {
      name: true,
      iva_excluded: true,
      fiscal_category_code: true,
      product_tax_assignments: {
        select: { tax_category_id: true, is_inclusive: true, tax_categories: { select: { name: true } } },
        orderBy: { tax_category_id: 'asc' },
      },
    },
  });
  if (!found) return null;
  return {
    name: found.name,
    iva_excluded: found.iva_excluded === true,
    fiscal_category_code: found.fiscal_category_code ?? null,
    assignments: found.product_tax_assignments.map((t) => ({
      tax_category_id: t.tax_category_id,
      name: t.tax_categories?.name ?? null,
      is_inclusive: t.is_inclusive === true,
    })),
  };
}
