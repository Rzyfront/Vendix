import { Prisma } from '@prisma/client';
import { OPENING_SOURCE_TYPE } from '../../../accounting/journal-entries/journal-entries.service';
import { HISTORICAL_SOURCE } from '../../accounting/portfolio-overlap';
import { importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import { query, type Db } from '../accounting/accounting-table-reader';
import { advancesWithoutEntry, advancesWithoutEntryText } from './advances';

/**
 * What the undo says of the advances that loaded WITHOUT entry (PERLA-O6 e.10):
 * the books keep showing them. It names who brings them in that account, the
 * balance or the historical entries, and says nothing when they go together.
 */

/** Which of `items` (without entry) do not have their account in the live balance of their own import: the notice of D17 (§9.5) is not theirs. */
async function outsideOwnBalance(db: Db, run: { id: number; store_id: number }, items: readonly number[]): Promise<{ id: number; account_code: string | null; amount: Prisma.Decimal }[]> {
  if (items.length === 0) return [];
  const found = await query<{ id: string; account_code: string | null; amount: string | null }>(
    db,
    importScopedSql`SELECT i."id"::text AS id, i."receipt" ->> 'account_code' AS account_code, f."amount"::text AS amount
      FROM "import_run_items" i JOIN "import_run_effects" f ON f."item_id" = i."id" AND f."run_id" = i."run_id"
      WHERE i."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'i')} AND i."id" = ANY(${items.map(BigInt)}::bigint[])
        AND f."kind" = 'accounting_entry' AND f."ref_status" = 'skipped_by_decision'
        AND NOT EXISTS (SELECT 1 FROM "import_run_items" o
          LEFT JOIN "accounting_entry_lines" l ON l."entry_id" = o."entity_id"
          LEFT JOIN "chart_of_accounts" c ON c."id" = l."account_id" AND c."organization_id" = o."organization_id"
          WHERE o."run_id" = i."run_id" AND o."store_id" = i."store_id" AND o."entity" = 'opening_balances' AND o."revert_status" <> 'reverted'
            AND (i."receipt" ->> 'account_code' IS NULL OR c."code" = i."receipt" ->> 'account_code'))`,
  );
  return found.map((f) => ({ id: Number(f.id), account_code: f.account_code, amount: new Prisma.Decimal(f.amount ?? 0) }));
}

/** Credit − debit the historical entries among `going` leave in each account: what goes out of the books in this same undo. */
async function takenOut(db: Db, run: { id: number; store_id: number }, going: readonly number[]): Promise<Map<string, Prisma.Decimal>> {
  const found = await query<{ code: string; net: string }>(
    db,
    importScopedSql`SELECT c."code", SUM(l."credit_amount" - l."debit_amount")::text AS net FROM "import_run_items" i
      JOIN "accounting_entry_lines" l ON l."entry_id" = i."entity_id" JOIN "chart_of_accounts" c ON c."id" = l."account_id" AND c."organization_id" = i."organization_id"
      WHERE i."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'i')} AND i."id" = ANY(${going.map(BigInt)}::bigint[]) AND i."entity" = 'journal_entries'
      GROUP BY c."code"`,
  );
  return new Map(found.map((f) => [f.code, new Prisma.Decimal(f.net)]));
}

/** «el balance que lo trae», «los asientos históricos que lo traen»: who moves these accounts now in the books of the store; `null` = no import does any more. */
async function broughtBy(db: Db, run: { id: number; store_id: number }, account_codes: readonly string[]): Promise<string | null> {
  if (account_codes.length === 0) return 'el balance o los asientos que lo traen';
  const found = await query<{ source: string }>(
    db,
    importScopedSql`SELECT DISTINCT e."source_type" AS source FROM "import_runs" r
      JOIN "accounting_entries" e ON e."organization_id" = r."organization_id" AND e."status"::text = 'posted' AND e."source_type" IN (${OPENING_SOURCE_TYPE}, ${HISTORICAL_SOURCE})
      JOIN "accounting_entities" n ON n."id" = e."accounting_entity_id" AND (n."store_id" IS NULL OR n."store_id" = r."store_id")
      JOIN "accounting_entry_lines" l ON l."entry_id" = e."id" JOIN "chart_of_accounts" c ON c."id" = l."account_id"
      WHERE r."id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'r')} AND c."code" = ANY(${[...account_codes]}::text[])`,
  );
  if (found.length === 0) return null;
  if (found.length > 1) return 'el balance o los asientos que lo traen';
  return found[0].source === HISTORICAL_SOURCE ? 'los asientos históricos que lo traen' : 'el balance que lo trae';
}

/**
 * Notice of undoing `undoing` (advances of one target); `going`: everything
 * this same undo takes out. Entries that go with them only silence it when
 * they carry the value of the advances: another one of $1.000 that happens to
 * move the account leaves the books as they were.
 */
export async function advancesLeftNotice(db: Db, run: { id: number; store_id: number }, undoing: readonly number[], going: readonly number[], may_read: boolean): Promise<string | null> {
  const loose = await outsideOwnBalance(db, run, undoing);
  if (loose.length === 0) return null;
  // Every advance that goes shares the same entries, whatever its target.
  const together = await outsideOwnBalance(db, run, going);
  const out = going.length > undoing.length ? await takenOut(db, run, going) : new Map<string, Prisma.Decimal>();
  const covered = (code: string | null): boolean => {
    const taken = code === null ? undefined : out.get(code);
    return !!taken && taken.gt(0) && taken.gte(together.filter((a) => a.account_code === code).reduce((sum, a) => sum.plus(a.amount), new Prisma.Decimal(0)));
  };
  const left = loose.filter((a) => !covered(a.account_code));
  if (left.length === 0) return null;
  const without = await advancesWithoutEntry(db, { store_id: run.store_id }, { run_id: run.id, items: left.map((a) => a.id) });
  if (without.count === 0) return null;
  const it = without.count === 1 ? 'lo' : 'los';
  const who = await broughtBy(db, run, [...new Set(left.flatMap((a) => a.account_code ?? []))]);
  const text = `${advancesWithoutEntryText(without, may_read)} porque tu contabilidad ya ${it} traía`;
  // Whoever brought it was undone: there is nothing else to send the person to undo.
  if (who === null) return `${text}, pero lo que ${it} traía ya no está. Revisa si contabilidad todavía muestra ese anticipo; si es así, ajústalo con un asiento.`;
  return `${text}: si ${it} deshaces, contabilidad seguirá mostrando ese anticipo. Ajústalo con un asiento o deshaz también ${who}.`;
}
