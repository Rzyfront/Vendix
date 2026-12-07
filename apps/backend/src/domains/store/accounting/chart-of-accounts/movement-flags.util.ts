/**
 * Minimal shape of a (scoped) `accounting_entry_lines` delegate: both the store
 * and the organization Prisma services expose it, each with its own tenant
 * scoping, so the helper never widens what the caller can read.
 */
export interface EntryLinesDelegate {
  findMany(args: {
    where: { account_id: { in: number[] } };
    select: { account_id: true };
    distinct: ['account_id'];
  }): Promise<Array<{ account_id: number }>>;
}

/**
 * Adds `has_movements` to each chart-of-accounts row: `true` when the account
 * has at least one posted journal line. One `DISTINCT account_id` query for
 * the whole page, never one per row.
 */
export async function withMovementFlags<T extends { id: number }>(
  entryLines: EntryLinesDelegate,
  rows: T[],
): Promise<Array<T & { has_movements: boolean }>> {
  if (rows.length === 0) return [];
  const used = await entryLines.findMany({
    where: { account_id: { in: rows.map((row) => row.id) } },
    select: { account_id: true },
    distinct: ['account_id'],
  });
  const used_ids = new Set(used.map((line) => line.account_id));
  return rows.map((row) => ({ ...row, has_movements: used_ids.has(row.id) }));
}
