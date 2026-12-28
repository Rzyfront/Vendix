import { Prisma } from '@prisma/client';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import { readEntryChains } from './entry-reversal-chain';
import { STAGING_IGNORED_TABLE_STATUSES } from '../staging/staging.types';
import { inRunFamily, runFamily } from './run-family';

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
 * inventory (§6.5.1 points 1.4 and 1.5); the ones of its retries too
 * (PERLA-U311 N2). By the end of their chain: one reversed by hand and
 * restored later counts. `but`: items being undone now; `any`: one is enough
 * (an undo asks once per entry).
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
        WHERE ${inRunFamily('i', run)} AND ${tenantSql(tenant, 'i')} AND i."entity" = 'journal_entries' AND i."action" = 'posted'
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

/** A historical entry that went out, but not from its own month (PERLA-U311 N1). */
export interface DisplacedEntry {
  entry_id: number;
  entry_number: string;
  /** Its own period. */
  month: string;
  /** The reversal that took it out: its number, its day (AAAA-MM-DD) and its period. */
  reversal: { entry_number: string; day: string; month: string } | null;
  /**
   * Voiding that reversal today and undoing the import again leaves nothing
   * in any month. Otherwise only the accountant can put it right.
   */
  fixable: boolean;
}

/**
 * Historical entries of the import that moved inventory, do not count any
 * more and still leave something in some month (PERLA-U311 N1): the net of
 * the WHOLE chain of reversals has to be zero in each month, by fiscal period
 * and by `entry_date`, because some reports read one and some the other. With
 * its load back in its own month, the inventory would be twice in between.
 * `only`: of these entries.
 */
export async function displacedHistoricalEntries(
  db: Db,
  run: { id: number; organization_id: number },
  prefix: string,
  { only }: { only?: readonly number[] } = {},
): Promise<DisplacedEntry[]> {
  if (only?.length === 0) return [];
  const tenant = { organization_id: run.organization_id };
  const rows = await importScopedQueryRaw<{ root: number; depth: number; status: string; entry_number: string; day: string; period_id: number; month: string }[]>(
    db,
    importScopedSql`WITH RECURSIVE "chain" AS (
        SELECT e."id" AS root, e."id", 0 AS depth, e."status"::text AS status, e."fiscal_period_id", to_char(e."entry_date", 'YYYY-MM') AS cut
        FROM "import_run_items" i
        JOIN "accounting_entries" e ON e."id" = i."entity_id" AND e."organization_id" = i."organization_id"
        WHERE ${inRunFamily('i', run)} AND ${tenantSql(tenant, 'i')} AND i."entity" = 'journal_entries' AND i."action" = 'posted' AND e."status"::text = 'voided'
          ${only ? Prisma.sql`AND e."id" = ANY(${[...only]}::int[])` : Prisma.empty}
          AND EXISTS (SELECT 1 FROM "accounting_entry_lines" l JOIN "chart_of_accounts" c ON c."id" = l."account_id"
            WHERE l."entry_id" = e."id" AND starts_with(c."code", ${prefix}))
        UNION ALL
        SELECT k.root, x."id", k.depth + 1, x."status"::text, x."fiscal_period_id", to_char(x."entry_date", 'YYYY-MM')
        FROM "chain" k JOIN "accounting_entries" x ON x."reversal_of_entry_id" = k."id" AND x."source_type" = 'reversal'
          AND ${tenantSql(tenant, 'x')} AND x."status"::text IN ('posted', 'voided')
        WHERE k.depth < ${MAX_CHAIN}
      ), "off" AS (
        (SELECT root FROM "chain" GROUP BY root, "fiscal_period_id" HAVING SUM(1 - 2 * (depth % 2)) <> 0
          UNION SELECT root FROM "chain" GROUP BY root, cut HAVING SUM(1 - 2 * (depth % 2)) <> 0)
        EXCEPT SELECT root FROM "chain" WHERE status = 'posted' AND depth % 2 = 0
      )
      SELECT k.root, k.depth, k.status, e."entry_number", to_char(e."entry_date", 'YYYY-MM-DD') AS day, e."fiscal_period_id" AS period_id, COALESCE(p."name", '') AS month
      FROM "chain" k JOIN "off" o ON o.root = k.root
      JOIN "accounting_entries" e ON e."id" = k."id" AND ${tenantSql(tenant, 'e')}
      LEFT JOIN "fiscal_periods" p ON p."id" = e."fiscal_period_id"
      ORDER BY k.root, k.depth, k."id"`,
  );
  const chains = new Map<number, typeof rows>();
  for (const row of rows) {
    const own = chains.get(Number(row.root));
    if (own) own.push(row);
    else chains.set(Number(row.root), [row]);
  }
  return [...chains].map(([entry_id, chain]): DisplacedEntry => {
    const [first] = chain;
    const last = chain[chain.length - 1];
    const reversal = last.status === 'posted' ? last : null;
    return {
      entry_id,
      entry_number: first.entry_number,
      month: first.month,
      reversal: reversal && { entry_number: reversal.entry_number, day: reversal.day, month: reversal.month },
      fixable: reversal !== null && chain.every((link, i) => Number(link.depth) === i) && endsAtZero(chain),
    };
  });
}

/** Longest chain of reversals that is followed. */
const MAX_CHAIN = 50;

interface ChainLink {
  depth: number;
  /** AAAA-MM-DD. */
  day: string;
  period_id: number;
}

/** The last reversal voided today («Anular» keeps its period and takes today's date) and the original undone in its own month. */
const endsAtZero = (chain: readonly ChainLink[]): boolean =>
  leavesNothing([...chain, { depth: chain.length, day: new Date().toISOString(), period_id: chain[chain.length - 1].period_id }, { ...chain[0], depth: chain.length + 1 }]);

/** Each month at zero, by fiscal period and by date. An even link adds and an odd one takes out. */
function leavesNothing(chain: readonly ChainLink[]): boolean {
  const links = chain.map((link) => ({ sign: Number(link.depth) % 2 === 0 ? 1 : -1, period: Number(link.period_id), cut: link.day.slice(0, 7) }));
  const zero = (key: (link: (typeof links)[number]) => string | number): boolean => {
    const net = new Map<string | number, number>();
    for (const link of links) net.set(key(link), (net.get(key(link)) ?? 0) + link.sign);
    return [...net.values()].every((n) => n === 0);
  };
  return zero((link) => link.period) && zero((link) => link.cut);
}

/**
 * Entry of the chain whose month and date the undo of each live entry takes,
 * so that the whole chain leaves nothing in any month (PERLA-U311 N1): the
 * original, unless what counts now is in the month of the last one (undone
 * in its own month and brought back today by voiding that reversal).
 */
export async function undoPlaces(db: Db, organization_id: number, entry_ids: readonly number[]): Promise<Map<number, number>> {
  if (entry_ids.length === 0) return new Map();
  const rows = await importScopedQueryRaw<(ChainLink & { root: number; id: number })[]>(
    db,
    importScopedSql`WITH RECURSIVE "chain" AS (
        SELECT e."id" AS root, e."id", 0 AS depth, e."fiscal_period_id", e."entry_date" FROM "accounting_entries" e
        WHERE e."id" = ANY(${[...entry_ids]}::int[]) AND ${tenantSql({ organization_id }, 'e')}
        UNION ALL
        SELECT k.root, x."id", k.depth + 1, x."fiscal_period_id", x."entry_date"
        FROM "chain" k JOIN "accounting_entries" x ON x."reversal_of_entry_id" = k."id" AND x."source_type" = 'reversal'
          AND ${tenantSql({ organization_id }, 'x')} AND x."status"::text IN ('posted', 'voided')
        WHERE k.depth < ${MAX_CHAIN}
      ) SELECT root, "id", depth, to_char("entry_date", 'YYYY-MM-DD') AS day, "fiscal_period_id" AS period_id FROM "chain" ORDER BY root, depth, "id"`,
  );
  const chains = new Map<number, typeof rows>();
  for (const row of rows) chains.set(Number(row.root), [...(chains.get(Number(row.root)) ?? []), row]);
  return new Map(
    [...chains].map(([root, chain]) => {
      const last = chain[chain.length - 1];
      const at = (place: ChainLink): boolean => leavesNothing([...chain, { ...place, depth: Number(last.depth) + 1 }]);
      return [root, !at(chain[0]) && at(last) ? Number(last.id) : root];
    }),
  );
}

/** Inventory that the entries of an import still owe: a sheet did not load, or brought less (PERLA-U311 Q2). */
export interface InitialStockGap {
  missing: Prisma.Decimal;
  /** Difference the person accepted by typing CARGAR. */
  accepted: Prisma.Decimal | null;
  /** Something is missing and nobody accepted it. */
  open: boolean;
}

/**
 * What the entries of the import said they would bring when its initial stock
 * went out, less what they brought. An entry undone later is not missing: the
 * person knows they took it out. One already undone when the stock went out
 * was never part of it. `null` = nothing of it is out.
 */
export async function initialStockGap(db: Db, run: { id: number; organization_id: number }, prefix: string): Promise<InitialStockGap | null> {
  const tenant = { organization_id: run.organization_id };
  const [out] = await importScopedQueryRaw<{ expected: Prisma.Decimal | null; accepted: Prisma.Decimal | null; reversal_id: number | null }[]>(
    db,
    importScopedSql`SELECT f."value_before" AS expected, f."value_after" AS accepted,
        (WITH RECURSIVE "chain" AS (
            SELECT f."ref_id" AS id, 0 AS depth
            UNION ALL
            SELECT x."id", k.depth + 1 FROM "chain" k JOIN "accounting_entries" x ON x."reversal_of_entry_id" = k.id AND x."source_type" = 'reversal'
              AND ${tenantSql(tenant, 'x')} WHERE k.depth < ${MAX_CHAIN}
          ) SELECT MAX(id) FROM "chain" WHERE depth > 0) AS reversal_id
      FROM "import_run_effects" f JOIN "import_run_items" i ON i."id" = f."item_id" AND i."run_id" = f."run_id"
      WHERE ${inRunFamily('i', run)} AND ${tenantSql(tenant, 'i')} AND i."entity" = ${INITIAL_STOCK_REGISTER} AND i."group_key" = ${prefix}
        AND f."kind" = ${INITIAL_STOCK_REGISTER_EFFECT} AND f."compensated_by_ref_id" IS NULL AND f."ref_status" = 'posted'
      ORDER BY f."id" DESC LIMIT 1`,
  );
  if (!out || out.expected === null) return null;
  const [brought] = await importScopedQueryRaw<{ net: Prisma.Decimal }[]>(
    db,
    importScopedSql`SELECT COALESCE(SUM(l."debit_amount" - l."credit_amount"), 0) AS net
      FROM "import_run_items" i
      JOIN "accounting_entry_lines" l ON l."entry_id" = i."entity_id"
      JOIN "chart_of_accounts" c ON c."id" = l."account_id" AND c."organization_id" = i."organization_id"
      WHERE ${inRunFamily('i', run)} AND ${tenantSql(tenant, 'i')} AND i."entity" = 'journal_entries' AND i."action" = 'posted' AND starts_with(c."code", ${prefix})
        AND NOT EXISTS (SELECT 1 FROM "accounting_entries" x WHERE x."reversal_of_entry_id" = i."entity_id" AND ${tenantSql(tenant, 'x')}
          AND x."id" < ${out.reversal_id === null ? 0 : Number(out.reversal_id)}::int
          AND NOT EXISTS (SELECT 1 FROM "accounting_entries" y WHERE y."reversal_of_entry_id" = x."id" AND ${tenantSql(tenant, 'y')}))`,
  );
  const missing = new Prisma.Decimal(out.expected).minus(brought?.net ?? 0);
  const accepted = out.accepted === null ? null : new Prisma.Decimal(out.accepted);
  return { missing, accepted, open: !missing.isZero() && !accepted?.eq(missing) };
}

/** Why a period cannot close because of an import (§6.5.1 point 1.3). */
export type InitialStockWait =
  /** It took initial loads out and nothing counts instead: not published yet, or undone and not back. */
  | { kind: 'unpublished' }
  /** Part of what replaced them never loaded (PERLA-U311 Q2). */
  | { kind: 'incomplete'; run_number: number; missing: Prisma.Decimal; way_out: InitialStockWayOut };

/**
 * How the person puts in what is missing: `continue` = a sheet never had its
 * turn (the load was cut or cancelled); `retry` = it failed; `none` = the 7
 * days are over, so neither those buttons nor the undo are there any more.
 */
export type InitialStockWayOut = 'continue' | 'retry' | 'none';

const TURN_OVER = ['applied', 'failed', ...STAGING_IGNORED_TABLE_STATUSES];

/** What the sheets of the import, and the close of the month, tell the person. */
export const INITIAL_STOCK_WAY_OUT: Readonly<Record<InitialStockWayOut, string>> = {
  continue: 'En el Importador, usa «Continuar» para cargar la hoja que falta, o deshaz la importación',
  retry: 'En el Importador, usa «Reintentar filas con error» para cargar la hoja que falta o para aceptar la diferencia (deja sus filas por fuera y escribe CARGAR), o deshaz la importación',
  none: 'Ya pasaron los 7 días para reintentar o deshacer: en Contabilidad, anula la reversión de la carga inicial y pide a tu contador que ajuste lo que ya trajeron tus asientos',
};

export async function initialStockWayOut(db: Db, run: { id: number; organization_id: number }, now = new Date()): Promise<InitialStockWayOut> {
  const [found] = await importScopedQueryRaw<{ in_time: boolean | null; waiting: boolean | null }[]>(
    db,
    importScopedSql`SELECT bool_or(r."status" NOT IN ('cancelled', 'expired') AND (r."undo_until" IS NULL OR r."undo_until" > ${now}::timestamptz)) AS in_time,
        bool_or(r."status" = 'partial' AND r."undo_until" - interval '1 hour' > ${now}::timestamptz AND EXISTS (
          SELECT 1 FROM "import_tables" t WHERE t."run_id" = r."id" AND ${tenantSql({ organization_id: run.organization_id }, 't')}
            AND t."target_key" = 'journal_entries' AND t."status" <> ALL(${TURN_OVER}::text[]))) AS waiting
      FROM "import_runs" r WHERE ${tenantSql({ organization_id: run.organization_id }, 'r')} AND r."id" = ANY(${await runFamily(db, run)}::int[])`,
  );
  if (found?.waiting) return 'continue';
  return found?.in_time ? 'retry' : 'none';
}

/**
 * Whether a period has initial loads an import took out and what it brought
 * instead is not all there. Closing it would leave the month without its
 * inventory. An import and its retries are the same one (PERLA-U311 N2).
 */
export async function periodWaitsForInitialStock(db: Db, organization_id: number, fiscal_period_id: number): Promise<InitialStockWait | null> {
  const taken = await importScopedQueryRaw<{ run_id: number; number: number; status: string; prefix: string; entry_id: number; entity_id: number }[]>(
    db,
    importScopedSql`SELECT i."run_id", r."number", r."status", i."group_key" AS prefix, e."id" AS entry_id, e."accounting_entity_id" AS entity_id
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
    const [{ run_id, number, status, prefix, entity_id }] = loads;
    let wait: InitialStockWait = { kind: 'unpublished' };
    if (!['queued', 'applying', 'reverting'].includes(status)) {
      const run = { id: Number(run_id), organization_id };
      const live = await liveHistoricalEntries(db, run, prefix, { any: true });
      const gap = live.length > 0 ? await initialStockGap(db, run, prefix) : null;
      if (live.length > 0 && !gap?.open) continue;
      if (gap) wait = { kind: 'incomplete', run_number: Number(number), missing: gap.missing, way_out: await initialStockWayOut(db, run) };
    }
    // Somebody may have put them back by hand.
    const chains = await readEntryChains(db, { organization_id, accounting_entity_id: Number(entity_id) }, loads.map((l) => Number(l.entry_id)));
    if ([...chains.values()].some((c) => c.kind === 'reverted')) return wait;
  }
  return null;
}
