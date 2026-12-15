import {
  firstCategoryAccountCode,
  normalizeAccountCode,
} from '../shared/entity-account-code';

/** Entity levels of the revenue-account cascade, most specific first. */
export interface RevenueAccountLevels {
  /** Account declared on the document line itself (invoice lines only). */
  line?: string | null;
  variant?: string | null;
  product?: string | null;
  product_categories?: Parameters<typeof firstCategoryAccountCode>[0];
}

/**
 * Ordered, de-duplicated account codes a sale line may post its revenue to:
 * line > variant > product > first category with an account. The posting
 * engine keeps the FIRST one that is usable in the entry's plan, so a level
 * with an unusable account never hides a valid level below it.
 */
export function revenueAccountCandidates(levels: RevenueAccountLevels): string[] {
  const ordered = [
    levels.line,
    levels.variant,
    levels.product,
    firstCategoryAccountCode(levels.product_categories),
  ];
  const seen = new Set<string>();
  for (const raw of ordered) {
    const code = normalizeAccountCode(raw);
    if (code) seen.add(code);
  }
  return [...seen];
}
