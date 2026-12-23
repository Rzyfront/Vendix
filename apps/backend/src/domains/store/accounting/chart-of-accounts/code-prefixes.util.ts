import { Prisma } from '@prisma/client';

/**
 * `code_prefixes` filter of the chart-of-accounts list: an account matches
 * when its code starts with any of the prefixes. Selectors restricted to some
 * PUC classes use it so pagination and `total` count only allowed accounts.
 * A prefix written as `!NN` excludes that branch inside the allowed ones
 * (e.g. `5,6,7,!54,!59` or `41,42,!4175`), mirroring the save-time rule.
 * Returns `null` when there is nothing to filter.
 */
export function codePrefixesWhere(
  prefixes: readonly string[] | undefined,
): Prisma.chart_of_accountsWhereInput | null {
  if (!prefixes?.length) return null;
  const include = prefixes.filter((p) => !p.startsWith('!'));
  const exclude = prefixes.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
  return {
    ...(include.length > 0 && {
      OR: include.map((p) => ({ code: { startsWith: p } })),
    }),
    ...(exclude.length > 0 && {
      NOT: exclude.map((p) => ({ code: { startsWith: p } })),
    }),
  };
}
