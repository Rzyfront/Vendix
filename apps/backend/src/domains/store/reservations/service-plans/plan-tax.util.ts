import { resolveLineTotals } from '@common/money-kernel/tax-inclusive-math';

/** Product tax assignments as read by the plan quotes (only the fields that matter). */
export interface PlanTaxAssignment {
  is_inclusive?: boolean | null;
  tax_categories?: {
    is_inclusive?: boolean | null;
    tax_rates?: Array<{ rate: unknown; is_inclusive?: boolean | null }> | null;
  } | null;
}

/** Prisma `select` of the product taxes a plan quote needs. */
export const PLAN_TAX_SELECT = {
  select: {
    is_inclusive: true,
    tax_categories: {
      select: { is_inclusive: true, tax_rates: { select: { rate: true, is_inclusive: true } } },
    },
  },
} as const;

/**
 * Plan amount with the product taxes: what the order charges for it. The plan price is
 * the line base the order feeds to the tax engine (`calculateProductTaxes`), so an
 * inclusive tax is already inside it and an additional one goes on top. Inclusive flag
 * precedence: assignment > category > first rate > additional (same as the storefront).
 */
export function planAmountWithTaxes(
  assignments: PlanTaxAssignment[] | null | undefined,
  amount: number,
): number {
  const rates = (assignments ?? []).flatMap((assignment) => {
    const inclusive =
      assignment?.is_inclusive ??
      assignment?.tax_categories?.is_inclusive ??
      assignment?.tax_categories?.tax_rates?.[0]?.is_inclusive ??
      false;
    return (assignment?.tax_categories?.tax_rates ?? []).map((tax) => ({
      rate: Number(String(tax.rate)),
      is_inclusive: !!inclusive,
    }));
  });
  if (rates.length === 0) return amount;
  return Math.round(resolveLineTotals(amount, rates).total * 100) / 100;
}
