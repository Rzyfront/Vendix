import { Prisma } from '@prisma/client';

/**
 * What the entries of an import still owe to the inventory accounts it took
 * its initial stock out of (§6.5.1). Pure: the close of the month, the preview
 * and the load share the lines among the accounts with the same rule.
 */

/** An account the import took its initial stock out of, with what its entries said they would bring to it. */
export interface StockDebt {
  /** Code that starts the account. */
  prefix: string;
  expected: Prisma.Decimal;
  /** Entry that took it out: a line already undone by then was never part of it. */
  since: number | null;
}

/** Net of the lines of an account. */
export interface StockLine {
  account_code: string;
  net: Prisma.Decimal;
  /** Entry that undid it. */
  undone_at?: number | null;
}

/**
 * What each account still misses. A line counts once, for the most specific
 * account it is in: it covers what that one misses, and the rest goes up to
 * the next one that also has it (PERLA-ASIENTOS 5). $300 in 143505 with $300
 * missing in 14 and in 143505 is for 143505; with $600 nothing is missing.
 * Without another one above, what is left over stays in the account.
 */
export function shareStockLines(debts: readonly StockDebt[], lines: readonly StockLine[]): Map<string, Prisma.Decimal> {
  const deepest = [...debts].sort((a, b) => b.prefix.length - a.prefix.length || a.prefix.localeCompare(b.prefix));
  const got = new Map(deepest.map((d) => [d.prefix, new Prisma.Decimal(0)]));
  const counts = (d: StockDebt, line: StockLine): boolean =>
    line.account_code.startsWith(d.prefix) && !(line.undone_at != null && d.since !== null && line.undone_at < d.since);
  for (const line of lines) {
    const own = deepest.find((d) => counts(d, line));
    if (own) got.set(own.prefix, got.get(own.prefix)!.plus(line.net));
  }
  const missing = new Map<string, Prisma.Decimal>();
  for (const [at, debt] of deepest.entries()) {
    const left = debt.expected.minus(got.get(debt.prefix)!);
    const above = left.isNegative() ? deepest.slice(at + 1).find((d) => debt.prefix.startsWith(d.prefix)) : undefined;
    if (above) got.set(above.prefix, got.get(above.prefix)!.plus(left.negated()));
    missing.set(debt.prefix, above ? new Prisma.Decimal(0) : left);
  }
  return missing;
}

/**
 * What a new account is owed, of the `total` the entries bring to it: without
 * the part that covers the accounts already pending, or it would be asked for
 * twice (the mapping changed halfway, and one account contains the other).
 */
export function newStockDebt(prefix: string, total: Prisma.Decimal, pending: readonly StockDebt[], lines: readonly StockLine[]): Prisma.Decimal {
  const others = pending.filter((d) => d.prefix !== prefix && (d.prefix.startsWith(prefix) || prefix.startsWith(d.prefix)));
  if (others.length === 0) return total;
  const under = others.filter((d) => d.prefix.startsWith(prefix));
  const reached = shareStockLines([...under, { prefix, expected: total, since: null }], lines);
  const own = under.reduce((rest, d) => rest.minus(d.expected.minus(reached.get(d.prefix)!)), total);
  // What the ones above would miss only because this one takes it.
  const before = shareStockLines(others, lines);
  const after = shareStockLines([...others, { prefix, expected: own, since: null }], lines);
  return others
    .filter((d) => prefix.startsWith(d.prefix))
    .reduce((rest, d) => rest.minus(Prisma.Decimal.max(after.get(d.prefix)!, 0).minus(Prisma.Decimal.max(before.get(d.prefix)!, 0))), own);
}
