import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { ImportDecisionKind } from '../contracts/imports-contract';

/** D17 (§6.4): «¿Tus saldos contables ya incluyen el inventario y la cartera?». */
const SUBLEDGERS: ImportDecisionKind = 'opening_includes_subledgers';

type Client = Parameters<typeof importScopedQueryRaw>[0];

/** Stores (`null`: the central warehouse) an answer speaks for. */
export type SubledgersStores = ReadonlySet<number | null>;

/**
 * Stores the card named (`suggested.details.stores`), when the stock of the
 * import goes to several: the answer is about their balances and nobody
 * else's. `null` = it named none, so it speaks for the store of the import.
 */
export function subledgersStoresOf(suggested: unknown): SubledgersStores | null {
  const { stores } = ((suggested as { details?: unknown } | null)?.details ?? {}) as { stores?: unknown };
  if (!Array.isArray(stores)) return null;
  return new Set(stores.map((store: { id: number | null }) => (store.id === null ? null : Number(store.id))));
}

/** The same, of the answer in force of a run. */
export async function subledgersStoresOfRun(db: Client, run_id: number, store_id: number): Promise<SubledgersStores | null> {
  const [card] = await importScopedQueryRaw<{ suggested: unknown }[]>(
    db,
    importScopedSql`SELECT d."suggested" FROM "import_decisions" d
      WHERE d."run_id" = ${run_id} AND ${tenantSql({ store_id }, 'd')} AND d."kind" = ${SUBLEDGERS}
        AND d."table_id" IS NULL AND d."status" = 'resolved'
      ORDER BY d."id" DESC LIMIT 1`,
  );
  return card ? subledgersStoresOf(card.suggested) : null;
}
