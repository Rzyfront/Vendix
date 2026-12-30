import { Prisma } from '@prisma/client';
import { OPENING_SOURCE_TYPE } from '../../accounting/journal-entries/journal-entries.service';
import { formatAmount } from '../adapters/accounting/opening-balances.plan';
import { SUBLEDGERS_KIND, countsOnBoth, countsOnRun, subledgersEntries, type SubledgerColumn } from '../adapters/import-subledgers-answer';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';

type Db = Parameters<typeof importScopedQueryRaw>[0];

const ENTITIES: Readonly<Record<SubledgerColumn, readonly string[]>> = {
  stock: ['inventory_adjustments', 'org_inventory_adjustments', 'inventory_batches'],
  receivables: ['receivables_opening'],
  payables: ['payables_opening'],
};

/** What loaded without an entry because the balance already had it (D17 = «Sí»). */
export interface IncludedInBalance {
  items: number;
  amount: Prisma.Decimal;
}

/** The stock is of the store of its warehouse, which may not be the one that imported it. */
const placeOf = (column: SubledgerColumn): Prisma.Sql =>
  column === 'stock' ? Prisma.sql`(SELECT w."store_id" FROM "inventory_locations" w WHERE w."id" = f."location_id")` : Prisma.sql`i."store_id"`;

/** Effects `f` of the items `i` still there that loaded without an entry, because their import answered «Sí» to D17. */
const withoutEntry = (column: SubledgerColumn): Prisma.Sql =>
  Prisma.sql`i."entity" = ANY(${[...ENTITIES[column]]}::text[]) AND i."revert_status" <> 'reverted'
        AND f."kind" = 'accounting_entry' AND f."ref_status" = 'skipped_by_decision'
        AND EXISTS (SELECT 1 FROM "import_decisions" d WHERE d."run_id" = i."run_id" AND d."table_id" IS NULL AND d."kind" = ${SUBLEDGERS_KIND}
          AND d."suggested" ->> 'column' = ${column} AND d."status" = 'resolved' AND starts_with(d."chosen" ->> 'value', 'yes:'))`;

/**
 * Stock or portfolio that loaded without an entry because the person said the
 * balance includes it, and is still there. It already uses that much of the
 * balance: another load of the same thing is compared with what is left.
 *
 * `books`: in every store that keeps that accounting, but the import
 * `except_run`. `run`: only those items of one import.
 */
export async function includedInBalance(
  db: Db,
  tenant: { store_id: number } | { organization_id: number },
  column: SubledgerColumn,
  of: { books: number; except_run: number },
): Promise<IncludedInBalance> {
  const [found] = await importScopedQueryRaw<{ items: number; amount: Prisma.Decimal | null }[]>(
    db,
    // The effect of the stock keeps what its writer computed (3.3000000000000003); its entry goes to the cent, row by row.
    importScopedSql`SELECT COUNT(DISTINCT i."id")::int AS items, SUM(ROUND(f."amount", 2)) AS amount
      FROM "import_run_effects" f JOIN "import_run_items" i ON i."id" = f."item_id" AND i."run_id" = f."run_id"
      WHERE ${tenantSql(tenant, 'i')} AND ${withoutEntry(column)} AND i."run_id" <> ${of.except_run} AND EXISTS (SELECT 1 FROM "accounting_entities" n
        WHERE n."id" = ${of.books} AND n."organization_id" = i."organization_id" AND (n."store_id" IS NULL OR n."store_id" = ${placeOf(column)}))`,
  );
  return { items: Number(found?.items ?? 0), amount: new Prisma.Decimal(found?.amount ?? 0) };
}

/** What the answer of D17 said of the books of a store. */
interface AnsweredBook {
  stores: (number | null)[];
  subject: string;
  live?: string;
}

/**
 * Undoing what loaded without an entry changes nothing in the books, and the
 * balance keeps bringing it (PERLA-CARTERA Q1). Each store is told of the
 * balance of its own books. The one of the same import is not this: while it
 * stays the undo already says it (`importRevertNotices`), and when it goes too
 * (`going`: everything that leaves) nothing is left of it. One that was there
 * before it does stay, with what it had left for this.
 */
export async function keptInBalance(
  db: Db,
  run: { id: number; store_id: number },
  undoing: readonly number[],
  column: SubledgerColumn,
  may_read = true,
  going: readonly number[] = undoing,
): Promise<string[]> {
  if (undoing.length === 0) return [];
  const mine = { store_id: run.store_id };
  const places = await importScopedQueryRaw<{ store_id: number | null; amount: Prisma.Decimal }[]>(
    db,
    importScopedSql`SELECT ${placeOf(column)} AS store_id, SUM(ROUND(f."amount", 2)) AS amount
      FROM "import_run_effects" f JOIN "import_run_items" i ON i."id" = f."item_id" AND i."run_id" = f."run_id"
      WHERE ${tenantSql(mine, 'i')} AND ${withoutEntry(column)} AND i."run_id" = ${run.id} AND i."id" = ANY(${undoing.map(BigInt)}::bigint[])
      GROUP BY 1`,
  );
  if (places.length === 0) return [];
  const [found] = await importScopedQueryRaw<{ own: boolean; stays: boolean; books: AnsweredBook[] | null }[]>(
    db,
    importScopedSql`SELECT COUNT(i."id") > 0 AS own, COUNT(i."id") FILTER (WHERE i."id" <> ALL(${going.map(BigInt)}::bigint[])) > 0 AS stays,
        (SELECT d."suggested" #> '{details,books}' FROM "import_decisions" d
          WHERE d."run_id" = r."id" AND d."table_id" IS NULL AND d."kind" = ${SUBLEDGERS_KIND} AND d."status" = 'resolved' AND d."suggested" ->> 'column' = ${column}
          ORDER BY d."id" DESC LIMIT 1) AS books
      FROM "import_runs" r LEFT JOIN "import_run_items" i ON i."run_id" = r."id" AND i."store_id" = r."store_id" AND i."entity" = 'opening_balances' AND i."revert_status" <> 'reverted'
      WHERE r."id" = ${run.id} AND ${tenantSql(mine, 'r')} GROUP BY r."id"`,
  );
  if (!found) return [];
  // Stores that share their books share what is left there too.
  const taken = new Map<AnsweredBook | number | null, { store_id: number | null; book?: AnsweredBook; amount: Prisma.Decimal }>();
  for (const place of places) {
    const store_id = place.store_id === null ? null : Number(place.store_id);
    const book = found.books?.find((b) => b.stores.includes(store_id));
    const before = taken.get(book ?? store_id);
    taken.set(book ?? store_id, { store_id, book, amount: new Prisma.Decimal(place.amount).plus(before?.amount ?? 0) });
  }
  let kept = new Prisma.Decimal(0);
  for (const { store_id, book, amount } of taken.values()) {
    // The balance of the import stays: the undo already says it, but only of the books it is in.
    if (found.stays && (!book || countsOnRun(book.subject))) continue;
    const both = !!book && countsOnBoth(book.subject);
    // It only counted on the balance that goes with it.
    if (found.own && book && countsOnRun(book.subject) && !both) continue;
    if (!(await balanceStays(db, run, store_id, book ? subledgersEntries(book.subject) : []))) continue;
    // Of the two together, only what the older one had for this.
    kept = kept.plus(both && book.live !== undefined ? Prisma.Decimal.max(0, Prisma.Decimal.min(amount, book.live)) : amount);
  }
  if (kept.isZero()) return [];
  const [what, it] = column === 'stock' ? ['este inventario', 'lo'] : ['esta cartera', 'la'];
  return [
    `Tus saldos iniciales siguen trayendo ${what}${may_read ? ` por $${formatAmount(kept)}` : ''} aunque ${it} deshagas: se cargó sin asiento porque el balance ya ${it} incluía. Tu contabilidad no cambia; ajústal${it === 'lo' ? 'o' : 'a'} con un asiento o reemplaza los saldos iniciales.`,
  ];
}

/** Still in the books of a store: one of the entries its answer named, or the balance of the import that took its place. */
async function balanceStays(db: Db, run: { id: number; store_id: number }, store_id: number | null, entry_ids: readonly number[]): Promise<boolean> {
  const [found] = await importScopedQueryRaw<{ stays: boolean }[]>(
    db,
    importScopedSql`SELECT EXISTS (SELECT 1 FROM "accounting_entries" e JOIN "accounting_entities" n ON n."id" = e."accounting_entity_id"
        WHERE e."organization_id" = r."organization_id" AND e."status" = 'posted'
          AND (e."id" = ANY(${[...entry_ids]}::int[])
            OR (e."source_type" = ${OPENING_SOURCE_TYPE} AND e."source_id" IS DISTINCT FROM r."id" AND (n."store_id" IS NULL OR n."store_id" = ${store_id}::int)))) AS stays
      FROM "import_runs" r WHERE r."id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'r')}`,
  );
  return !!found?.stays;
}
