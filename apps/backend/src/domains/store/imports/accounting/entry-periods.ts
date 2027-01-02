import type { Prisma } from '@prisma/client';
import { lockFiscalYear, yearsOfRange } from '../../accounting/fiscal-periods/fiscal-period-lifecycle.service';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';

type Db = Prisma.TransactionClient;

export interface EntityScope {
  organization_id: number;
  accounting_entity_id: number;
}

/** A month that has to be open is closed: the transaction that asked for it rolls back. */
export class EntryPeriodClosedError extends Error {
  constructor(
    readonly period: { id: number; name: string },
    /** One of the entries of that month. */
    readonly entry_id: number,
  ) {
    super(`el periodo ${period.name} está cerrado`);
    this.name = 'EntryPeriodClosedError';
  }
}

/**
 * Holds the months of `entry_ids` until `tx` ends: the close of a month (or
 * of the year) takes the same lock first, so it waits and then sees what was
 * written. A month closed meanwhile throws. Before any numbering lock, the
 * order the annual close takes them; and in ONE call per transaction, because
 * the years are only sorted inside of it: two calls may cross with another
 * transaction (PERLA-U311 Q1).
 *
 * `also`: entries whose year is held too, but whose month may be closed.
 */
export async function holdEntryPeriods(tx: Db, scope: EntityScope, entry_ids: readonly number[], also: readonly number[] = []): Promise<void> {
  const all = [...new Set([...entry_ids, ...also])];
  if (all.length === 0) return;
  const periods = await importScopedQueryRaw<{ id: number; name: string; start_date: Date; end_date: Date; entry_id: number | null }[]>(
    tx,
    importScopedSql`SELECT p."id", p."name", p."start_date", p."end_date", (MIN(e."id") FILTER (WHERE e."id" = ANY(${[...entry_ids]}::int[])))::int AS entry_id
      FROM "accounting_entries" e JOIN "fiscal_periods" p ON p."id" = e."fiscal_period_id"
      WHERE e."id" = ANY(${all}::int[]) AND e."accounting_entity_id" = ${scope.accounting_entity_id}
        AND ${tenantSql({ organization_id: scope.organization_id }, 'e')}
      GROUP BY p."id" ORDER BY p."id"`,
  );
  const years = [...new Set(periods.flatMap((p) => yearsOfRange(new Date(p.start_date), new Date(p.end_date))))].sort((a, b) => a - b);
  for (const year of years) await lockFiscalYear(tx, scope.accounting_entity_id, year);
  for (const period of periods) {
    if (period.entry_id === null) continue;
    // Locks the row too: under Serializable, a close committed while this waited is a conflict to run again.
    const open = await importScopedExecuteRaw(
      tx,
      importScopedSql`SELECT 1 FROM "fiscal_periods" WHERE "id" = ${period.id} AND "status"::text = 'open'
        AND ${tenantSql({ organization_id: scope.organization_id })} FOR SHARE`,
    );
    if (open === 0) throw new EntryPeriodClosedError({ id: Number(period.id), name: period.name }, Number(period.entry_id));
  }
}
