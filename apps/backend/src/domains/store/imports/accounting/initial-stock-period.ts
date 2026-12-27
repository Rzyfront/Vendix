import { Prisma } from '@prisma/client';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import { readEntryChains } from './entry-reversal-chain';

/**
 * Entity of the item where a run writes down the initial loads it took out
 * (§6.5.1, u3-11): it is not a record of the store, so the undo and the
 * counters leave it out.
 */
export const INITIAL_STOCK_REGISTER = 'initial_stock_entries';
export const INITIAL_STOCK_REGISTER_EFFECT = 'relation_link';

type Db = Prisma.TransactionClient;

export interface LiveHistoricalEntry {
  item_id: number;
  entry_id: number;
  table_id: string;
}

/**
 * Historical entries of the run, of every sheet, that still count and move
 * inventory (§6.5.1 points 1.4 and 1.5). By the end of their chain: one
 * reversed by hand and restored later counts. `but`: items being undone now;
 * `any`: one is enough (an undo asks once per entry).
 */
export async function liveHistoricalEntries(
  db: Db,
  run: { id: number; organization_id: number },
  prefix: string,
  { but = [], any = false }: { but?: readonly number[]; any?: boolean } = {},
): Promise<LiveHistoricalEntry[]> {
  const tenant = { organization_id: run.organization_id };
  const read = (state: Prisma.Sql, limit: Prisma.Sql) =>
    importScopedQueryRaw<{ item_id: bigint; entry_id: number; table_id: bigint; entity_id: number }[]>(
      db,
      importScopedSql`SELECT i."id" AS item_id, e."id" AS entry_id, i."table_id", e."accounting_entity_id" AS entity_id
        FROM "import_run_items" i
        JOIN "accounting_entries" e ON e."id" = i."entity_id" AND e."organization_id" = i."organization_id"
        WHERE i."run_id" = ${run.id} AND ${tenantSql(tenant, 'i')} AND i."entity" = 'journal_entries' AND i."action" = 'posted'
          AND i."id" <> ALL(${but.map(BigInt)}::bigint[]) AND ${state}
          AND EXISTS (SELECT 1 FROM "accounting_entry_lines" l JOIN "chart_of_accounts" c ON c."id" = l."account_id"
            WHERE l."entry_id" = e."id" AND starts_with(c."code", ${prefix}))
        ORDER BY i."id" ${limit}`,
    );
  const posted = await read(Prisma.sql`e."status"::text = 'posted'`, any ? Prisma.sql`LIMIT 1` : Prisma.empty);
  // Voided, and so is its reversal: only the chain says whether it counts.
  const moved =
    any && posted.length > 0
      ? []
      : await read(
          Prisma.sql`e."status"::text = 'voided' AND EXISTS (SELECT 1 FROM "accounting_entries" x
            WHERE x."reversal_of_entry_id" = e."id" AND x."organization_id" = e."organization_id" AND x."status"::text = 'voided')`,
          Prisma.empty,
        );
  const again: typeof moved = [];
  for (const accounting_entity_id of new Set(moved.map((r) => Number(r.entity_id)))) {
    const own = moved.filter((r) => Number(r.entity_id) === accounting_entity_id);
    const chains = await readEntryChains(db, { ...tenant, accounting_entity_id }, own.map((r) => Number(r.entry_id)));
    again.push(...own.filter((r) => chains.get(Number(r.entry_id))?.kind === 'live'));
  }
  return [...posted, ...again]
    .map((r) => ({ item_id: Number(r.item_id), entry_id: Number(r.entry_id), table_id: String(r.table_id) }))
    .sort((a, b) => a.item_id - b.item_id);
}

/**
 * Whether a period has initial loads an import took out and nothing counts
 * instead: it has not published its entries, or it undid them and has not
 * brought the loads back. Closing it would leave the month without its
 * inventory (§6.5.1 point 1.3).
 */
export async function periodWaitsForInitialStock(db: Db, organization_id: number, fiscal_period_id: number): Promise<boolean> {
  const taken = await importScopedQueryRaw<{ run_id: number; status: string; prefix: string; entry_id: number; entity_id: number }[]>(
    db,
    importScopedSql`SELECT i."run_id", r."status", i."group_key" AS prefix, e."id" AS entry_id, e."accounting_entity_id" AS entity_id
      FROM "import_run_items" i
      JOIN "import_runs" r ON r."id" = i."run_id"
      JOIN "import_run_effects" f ON f."item_id" = i."id" AND f."run_id" = i."run_id" AND f."kind" = ${INITIAL_STOCK_REGISTER_EFFECT}
        AND f."compensated_by_ref_id" IS NULL AND f."ref_status" = 'posted'
      JOIN "accounting_entries" e ON e."id" = f."ref_id" AND e."organization_id" = i."organization_id"
      WHERE ${tenantSql({ organization_id }, 'i')} AND i."entity" = ${INITIAL_STOCK_REGISTER} AND e."fiscal_period_id" = ${fiscal_period_id}`,
  );
  const runs = new Map<string, typeof taken>();
  for (const load of taken) {
    const key = `${load.run_id}:${load.prefix}`;
    const own = runs.get(key);
    if (own) own.push(load);
    else runs.set(key, [load]);
  }
  for (const loads of runs.values()) {
    const [{ run_id, status, prefix, entity_id }] = loads;
    if (!['queued', 'applying', 'reverting'].includes(status)) {
      const live = await liveHistoricalEntries(db, { id: Number(run_id), organization_id }, prefix, { any: true });
      if (live.length > 0) continue;
    }
    // Somebody may have put them back by hand.
    const chains = await readEntryChains(db, { organization_id, accounting_entity_id: Number(entity_id) }, loads.map((l) => Number(l.entry_id)));
    if ([...chains.values()].some((c) => c.kind === 'reverted')) return true;
  }
  return false;
}
