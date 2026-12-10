import { Prisma } from '@prisma/client';

/**
 * `code_prefixes` filter of the chart-of-accounts list: an account matches
 * when its code starts with any of the prefixes. Selectors restricted to some
 * PUC classes use it so pagination and `total` count only allowed accounts.
 * Returns `null` when there is nothing to filter.
 */
export function codePrefixesWhere(
  prefixes: readonly string[] | undefined,
): Prisma.chart_of_accountsWhereInput | null {
  if (!prefixes?.length) return null;
  return { OR: prefixes.map((p) => ({ code: { startsWith: p } })) };
}
