import type { Prisma } from '@prisma/client';
import type { FiscalScopeService } from '../../../../common/services/fiscal-scope.service';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import { IMPORT_TARGET_PERMISSIONS, type ImportTableNotice, type ImportTargetKey } from '../contracts/imports-contract';
import { IMPORT_TARGET_NOTICES } from '../staging/staging.types';

/**
 * Books of the whole organization (`fiscal_scope = ORGANIZATION`,
 * odd/tasks/importador-universal.md §5.5, §6.6): what an import posts or
 * undoes there changes the accounting of every store, so besides each
 * accounting permission of the store its pair `organization:accounting:*` is
 * asked for. The ONE rule of the targets that write there (chart of accounts,
 * historical entries, opening balances, portfolio and customer balances): the preview, the confirmation, the worker and the undo
 * read it here. With books per store it asks for nothing.
 */

type Db = Prisma.TransactionClient;
type Granted = readonly string[] | 'all';

const STORE_ACCOUNTING = 'store:accounting:';
export const VOID_ENTRIES = `${STORE_ACCOUNTING}journal_entries:void`;

/** The pairs of the accounting permissions of `permissions`; the others have none. */
export const organizationPairs = (permissions: readonly string[]): string[] => [
  ...new Set(permissions.filter((p) => p.startsWith(STORE_ACCOUNTING)).map((p) => `organization:${p.slice('store:'.length)}`)),
];

/** `permission`, and its pair when the books are shared. */
export function mayInBooks(granted: Granted, permission: string, shared_stores: number | null): boolean {
  if (granted === 'all') return true;
  return [permission, ...(shared_stores === null ? [] : organizationPairs([permission]))].every((p) => granted.includes(p));
}

/** Open stores that keep these books, or `null` when they are only of this one: a closed store has nothing to be told. Before the entity exists too. */
export async function storesSharingBooks(db: Db, fiscalScope: Pick<FiscalScopeService, 'getFiscalScope'>, organization_id: number): Promise<number | null> {
  // With a client the scope is read again, never from the cache.
  if ((await fiscalScope.getFiscalScope(organization_id, db)) !== 'ORGANIZATION') return null;
  return db.stores.count({ where: { organization_id, is_active: true } });
}

/** What loading `target` asks for besides «Cargar» of §5.5. */
export async function sharedLoadPermissions(
  db: Db,
  fiscalScope: Pick<FiscalScopeService, 'getFiscalScope'>,
  target: ImportTargetKey,
  organization_id: number,
): Promise<string[]> {
  if ((await fiscalScope.getFiscalScope(organization_id, db)) !== 'ORGANIZATION') return [];
  return organizationPairs(Object.values(IMPORT_TARGET_PERMISSIONS[target].load).flat());
}

const storesText = (stores: number): string => (stores === 1 ? '1 tienda' : `${stores.toLocaleString('es-CO')} tiendas`);

/** «Esta contabilidad es de la organización: afecta a 4 tiendas». */
export const sharedBooksText = (stores: number): string => `Esta contabilidad es de la organización: afecta a ${storesText(stores)}`;

export const sharedBooksNotice = (stores: number | null): ImportTableNotice[] =>
  stores === null ? [] : [{ key: IMPORT_TARGET_NOTICES.organizationAccounting, params: { stores: stores.toLocaleString('es-CO'), message: sharedBooksText(stores) } }];

/**
 * Whether any of these items is in books of the organization: its entry (the
 * opening portfolio, the customer balances and the layaway plans keep theirs in the receipt; without
 * entry, undoing it moves no books) or its account. By the entity of that
 * record, not by the scope of today: that is the one the undo changes.
 */
async function undoesSharedBooks(db: Db, run: { id: number; store_id: number }, item_ids: readonly number[]): Promise<boolean> {
  if (item_ids.length === 0) return false;
  const [found] = await importScopedQueryRaw<{ shared: boolean }[]>(
    db,
    importScopedSql`SELECT EXISTS (SELECT 1 FROM "import_run_items" i
        LEFT JOIN "accounting_entries" e ON e."organization_id" = i."organization_id" AND e."id" = CASE
          WHEN i."entity" IN ('journal_entries', 'opening_balances') THEN i."entity_id"
          WHEN i."entity" IN ('receivables_opening', 'payables_opening', 'wallets_opening', 'layaway_opening') THEN (i."receipt" ->> 'opening_entry_id')::int END
        LEFT JOIN "chart_of_accounts" c ON i."entity" = 'chart_of_accounts' AND c."id" = i."entity_id" AND c."organization_id" = i."organization_id"
        JOIN "accounting_entities" n ON n."id" = COALESCE(e."accounting_entity_id", c."accounting_entity_id")
        WHERE i."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'i')}
          AND i."id" = ANY(${item_ids.map(BigInt)}::bigint[]) AND n."store_id" IS NULL) AS shared`,
  );
  return !!found?.shared;
}

/** What undoing `item_ids` asks for besides «Deshacer» of §5.5. */
export async function sharedRevertPermissions(db: Db, target: ImportTargetKey, run: { id: number; store_id: number }, item_ids: readonly number[]): Promise<string[]> {
  if (!(await undoesSharedBooks(db, run, item_ids))) return [];
  return organizationPairs(IMPORT_TARGET_PERMISSIONS[target].revert ?? []);
}

/** «Esta reversión afecta la contabilidad de 4 tiendas» (§6.6). */
export async function sharedRevertNotices(db: Db, run: { id: number; store_id: number }, item_ids: readonly number[]): Promise<string[]> {
  if (!(await undoesSharedBooks(db, run, item_ids))) return [];
  const stores = await db.stores.count({ where: { is_active: true, organizations: { import_runs: { some: { id: run.id } } } } });
  return [`Esta reversión afecta la contabilidad de ${storesText(stores)}.`];
}
