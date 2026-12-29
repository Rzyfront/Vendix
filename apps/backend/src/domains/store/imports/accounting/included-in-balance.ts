import { Prisma } from '@prisma/client';
import { OPENING_SOURCE_TYPE } from '../../accounting/journal-entries/journal-entries.service';
import { formatAmount } from '../adapters/accounting/opening-balances.plan';
import { SUBLEDGERS_KIND, type SubledgerColumn } from '../adapters/import-subledgers-answer';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';

type Db = Parameters<typeof importScopedQueryRaw>[0];

const ENTITIES: Readonly<Record<SubledgerColumn, readonly string[]>> = {
  stock: ['inventory_adjustments', 'org_inventory_adjustments'],
  receivables: ['receivables_opening'],
  payables: ['payables_opening'],
};

/** What loaded without an entry because the balance already had it (D17 = «Sí»). */
export interface IncludedInBalance {
  items: number;
  amount: Prisma.Decimal;
}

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
  of: { books: number; except_run: number } | { run: number; items: readonly number[] },
): Promise<IncludedInBalance> {
  // The stock is of the store of its warehouse, which may not be the one that imported it.
  const place = column === 'stock'
    ? Prisma.sql`(SELECT w."store_id" FROM "inventory_locations" w WHERE w."id" = f."location_id")`
    : Prisma.sql`i."store_id"`;
  const which = 'run' in of
    ? Prisma.sql`i."run_id" = ${of.run} AND i."id" = ANY(${of.items.map(BigInt)}::bigint[])`
    : Prisma.sql`i."run_id" <> ${of.except_run} AND EXISTS (SELECT 1 FROM "accounting_entities" n
        WHERE n."id" = ${of.books} AND n."organization_id" = i."organization_id" AND (n."store_id" IS NULL OR n."store_id" = ${place}))`;
  const [found] = await importScopedQueryRaw<{ items: number; amount: Prisma.Decimal | null }[]>(
    db,
    // The effect of the stock keeps what its writer computed (3.3000000000000003); its entry goes to the cent, row by row.
    importScopedSql`SELECT COUNT(DISTINCT i."id")::int AS items, SUM(ROUND(f."amount", 2)) AS amount
      FROM "import_run_effects" f JOIN "import_run_items" i ON i."id" = f."item_id" AND i."run_id" = f."run_id"
      WHERE ${tenantSql(tenant, 'i')} AND i."entity" = ANY(${[...ENTITIES[column]]}::text[]) AND i."revert_status" <> 'reverted'
        AND f."kind" = 'accounting_entry' AND f."ref_status" = 'skipped_by_decision' AND ${which}
        AND EXISTS (SELECT 1 FROM "import_decisions" d WHERE d."run_id" = i."run_id" AND d."table_id" IS NULL AND d."kind" = ${SUBLEDGERS_KIND}
          AND d."suggested" ->> 'column' = ${column} AND d."status" = 'resolved' AND starts_with(d."chosen" ->> 'value', 'yes:'))`,
  );
  return { items: Number(found?.items ?? 0), amount: new Prisma.Decimal(found?.amount ?? 0) };
}

/**
 * Undoing what loaded without an entry changes nothing in the books, and the
 * balance keeps bringing it (PERLA-CARTERA Q1). With the balance in the same
 * import the undo already says it (`importRevertNotices`): this is about the
 * one that was there before.
 */
export async function keptInBalance(
  db: Db,
  run: { id: number; store_id: number },
  undoing: readonly number[],
  column: SubledgerColumn,
  may_read = true,
): Promise<string[]> {
  if (undoing.length === 0) return [];
  const { items, amount } = await includedInBalance(db, { store_id: run.store_id }, column, { run: run.id, items: undoing });
  if (items === 0) return [];
  const [found] = await importScopedQueryRaw<{ own: boolean; live: boolean }[]>(
    db,
    // Still in the books: the balance the answer named (`live:<entries>`, also beside the one of the import), or the import that took its place.
    importScopedSql`SELECT
        EXISTS (SELECT 1 FROM "import_run_items" i WHERE i."run_id" = r."id" AND i."store_id" = r."store_id" AND i."entity" = 'opening_balances' AND i."revert_status" <> 'reverted') AS own,
        EXISTS (SELECT 1 FROM "accounting_entries" e JOIN "accounting_entities" n ON n."id" = e."accounting_entity_id"
          WHERE e."organization_id" = r."organization_id" AND e."status" = 'posted'
            AND ((e."source_type" = ${OPENING_SOURCE_TYPE} AND (n."store_id" IS NULL OR n."store_id" = r."store_id"))
              OR EXISTS (SELECT 1 FROM "import_decisions" d, jsonb_array_elements(d."suggested" #> '{details,books}') b
                WHERE d."run_id" = r."id" AND d."table_id" IS NULL AND d."kind" = ${SUBLEDGERS_KIND} AND d."status" = 'resolved' AND d."suggested" ->> 'column' = ${column}
                  AND starts_with(b ->> 'subject', 'live:') AND e."id"::text = ANY(string_to_array(split_part(substr(b ->> 'subject', 6), '+', 1), ','))))) AS live
      FROM "import_runs" r WHERE r."id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'r')}`,
  );
  if (!found?.live || found.own) return [];
  const [what, it] = column === 'stock' ? ['este inventario', 'lo'] : ['esta cartera', 'la'];
  return [
    `Tus saldos iniciales siguen trayendo ${what}${may_read ? ` por $${formatAmount(amount)}` : ''} aunque ${it} deshagas: se cargó sin asiento porque el balance ya ${it} incluía. Tu contabilidad no cambia; ajústal${it === 'lo' ? 'o' : 'a'} con un asiento o reemplaza los saldos iniciales.`,
  ];
}
