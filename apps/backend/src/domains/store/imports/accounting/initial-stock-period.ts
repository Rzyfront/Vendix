import { Prisma } from '@prisma/client';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import { MANUAL_SOURCE_TYPE } from '../../accounting/source-documents/source-document-registry';
import { readEntryChains, type EntryChainState } from './entry-reversal-chain';
import { formatAmount } from '../adapters/accounting/opening-balances.plan';
import { STAGING_IGNORED_TABLE_STATUSES } from '../staging/staging.types';
import { inRunFamily, runFamily } from './run-family';
import { shareStockLines, type StockDebt, type StockLine } from './stock-debts';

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
export interface InitialStockGap extends StockDebt {
  /** Below zero, what is left over. */
  missing: Prisma.Decimal;
  /** Difference the person accepted by typing CARGAR. */
  accepted: Prisma.Decimal | null;
  /** Something is missing, nobody accepted it and no adjustment of the accountant covers it. */
  open: boolean;
  /** Value of the loads whose stock was undone: they can never come back. `null` = none. */
  undone: Prisma.Decimal | null;
  /** The stock of every load that is out was undone: nothing of it is left in the warehouse. */
  all_undone: boolean;
  /** Month of the first load that is out: the adjustment has to be in it. */
  month: string;
}

export interface InitialStockGaps {
  /** By the code that starts the account they were taken out of. */
  gaps: ReadonlyMap<string, InitialStockGap>;
  /** What the entries of the import left in the books, by account. */
  lines: readonly StockLine[];
}

/** Whether the stock of the load of a register effect was undone. */
export const stockUndoneSql = (effect: string): Prisma.Sql => {
  const f = Prisma.raw(`"${effect}"`);
  return Prisma.sql`EXISTS (SELECT 1 FROM "accounting_entries" u
    JOIN "import_run_effects" a ON a."organization_id" = u."organization_id" AND a."kind" = 'inventory_adjustment'
      AND a."ref_id" = u."source_id" AND a."compensated_by_ref_id" IS NOT NULL
    WHERE u."id" = ${f}."ref_id" AND u."organization_id" = ${f}."organization_id")`;
};

/**
 * What the entries of the import said they would bring when its initial stock
 * went out, less what they brought, account by account ({@link shareStockLines}).
 * An entry undone later is not missing: the person knows they took it out. One
 * already undone when the stock went out was never part of it. A load brought
 * back by hand counts again and owes nothing.
 */
export async function initialStockGaps(db: Db, run: { id: number; organization_id: number }): Promise<InitialStockGaps> {
  const { debts, gaps, lines } = await rawStockGaps(db, run);
  // Out of time and with the stock already undone, only the accountant can put the difference in.
  const adjustable = adjustableDebts(debts, gaps);
  if (adjustable.length > 0 && (await initialStockWayOut(db, run)) === 'none') {
    for (const prefix of await adjustedByHand(db, run, adjustable)) gaps.get(prefix)!.open = false;
  }
  return { gaps, lines };
}

/** A debt with where its adjustment has to go. */
type PlacedDebt = StockDebt & { period_id: number; entity_id: number };

/** What only an entry of the accountant can cover: `expected` is the difference. */
const adjustableDebts = (debts: readonly PlacedDebt[], gaps: ReadonlyMap<string, InitialStockGap>): PlacedDebt[] =>
  debts.filter((d) => gaps.get(d.prefix)!.undone && gaps.get(d.prefix)!.open).map((d) => ({ ...d, expected: gaps.get(d.prefix)!.missing }));

/** {@link initialStockGaps} before looking at the entries of the accountant. */
async function rawStockGaps(db: Db, run: { id: number; organization_id: number }): Promise<{ debts: readonly PlacedDebt[]; gaps: Map<string, InitialStockGap>; lines: readonly StockLine[] }> {
  const tenant = { organization_id: run.organization_id };
  const loads = await importScopedQueryRaw<
    {
      prefix: string; entry_id: number; entity_id: number; amount: Prisma.Decimal | null; expected: Prisma.Decimal | null; accepted: Prisma.Decimal | null;
      stock_undone: boolean; period_id: number; month: string; starts: Date;
    }[]
  >(
    db,
    importScopedSql`SELECT i."group_key" AS prefix, f."ref_id" AS entry_id, e."accounting_entity_id" AS entity_id, f."amount", f."value_before" AS expected, f."value_after" AS accepted,
        ${stockUndoneSql('f')} AS stock_undone, p."id" AS period_id, p."name" AS month, p."start_date" AS starts
      FROM "import_run_effects" f JOIN "import_run_items" i ON i."id" = f."item_id" AND i."run_id" = f."run_id"
      JOIN "accounting_entries" e ON e."id" = f."ref_id" AND e."organization_id" = i."organization_id"
      JOIN "fiscal_periods" p ON p."id" = e."fiscal_period_id"
      WHERE ${inRunFamily('i', run)} AND ${tenantSql(tenant, 'i')} AND i."entity" = ${INITIAL_STOCK_REGISTER}
        AND f."kind" = ${INITIAL_STOCK_REGISTER_EFFECT} AND f."compensated_by_ref_id" IS NULL AND f."ref_status" = 'posted'
      ORDER BY f."id"`,
  );
  const gaps = new Map<string, InitialStockGap>();
  if (loads.length === 0) return { debts: [], gaps, lines: [] };
  const chains = new Map<number, EntryChainState>();
  for (const entity_id of new Set(loads.map((l) => Number(l.entity_id)))) {
    const own = loads.filter((l) => Number(l.entity_id) === entity_id).map((l) => Number(l.entry_id));
    for (const [id, chain] of await readEntryChains(db, { ...tenant, accounting_entity_id: entity_id }, own)) chains.set(id, chain);
  }
  const chainOf = (l: { entry_id: number }) => chains.get(Number(l.entry_id));
  const debts: (Omit<InitialStockGap, 'missing' | 'open'> & { period_id: number; entity_id: number })[] = [];
  for (const prefix of new Set(loads.map((l) => l.prefix))) {
    const own = loads.filter((l) => l.prefix === prefix);
    const out = own.filter((l) => chainOf(l)?.kind === 'reverted').sort((x, y) => x.starts.getTime() - y.starts.getTime());
    // What was said when the last one went out: it already counts the ones before.
    const last = own[own.length - 1];
    if (out.length === 0 || last.expected === null) continue;
    const undone = out.filter((l) => l.stock_undone);
    // Brought back by hand, its last entry took nothing out: the last load still out says since when.
    const chain = chainOf([...own].reverse().find((l) => chainOf(l)?.kind === 'reverted')!);
    debts.push({
      prefix,
      expected: new Prisma.Decimal(last.expected),
      accepted: last.accepted === null ? null : new Prisma.Decimal(last.accepted),
      since: chain && chain.reversals > 0 ? chain.last_id : null,
      undone: undone.length === 0 ? null : undone.reduce((sum, l) => sum.plus(l.amount ?? 0), new Prisma.Decimal(0)),
      all_undone: undone.length === out.length,
      month: out[0].month,
      period_id: Number(out[0].period_id),
      entity_id: Number(out[0].entity_id),
    });
  }
  if (debts.length === 0) return { debts, gaps, lines: [] };
  const found = await importScopedQueryRaw<{ code: string; net: Prisma.Decimal; undone_at: number | null }[]>(
    db,
    importScopedSql`SELECT c."code", SUM(l."debit_amount" - l."credit_amount") AS net, x.undone_at
      FROM "import_run_items" i
      JOIN "accounting_entry_lines" l ON l."entry_id" = i."entity_id"
      JOIN "chart_of_accounts" c ON c."id" = l."account_id" AND c."organization_id" = i."organization_id"
      LEFT JOIN LATERAL (SELECT MIN(x."id") AS undone_at FROM "accounting_entries" x WHERE x."reversal_of_entry_id" = i."entity_id" AND ${tenantSql(tenant, 'x')}
        AND NOT EXISTS (SELECT 1 FROM "accounting_entries" y WHERE y."reversal_of_entry_id" = x."id" AND ${tenantSql(tenant, 'y')})) x ON true
      WHERE ${inRunFamily('i', run)} AND ${tenantSql(tenant, 'i')} AND i."entity" = 'journal_entries' AND i."action" = 'posted'
        AND EXISTS (SELECT 1 FROM unnest(${debts.map((d) => d.prefix)}::text[]) AS v(prefix) WHERE starts_with(c."code", v.prefix))
      GROUP BY c."code", x.undone_at ORDER BY c."code"`,
  );
  const lines = found.map((l): StockLine => ({ account_code: l.code, net: new Prisma.Decimal(l.net), undone_at: l.undone_at === null ? null : Number(l.undone_at) }));
  const missing = shareStockLines(debts, lines);
  for (const { period_id: _period, entity_id: _entity, ...debt } of debts) {
    const left = missing.get(debt.prefix)!;
    gaps.set(debt.prefix, { ...debt, missing: left, open: !left.isZero() && !debt.accepted?.eq(left) });
  }
  return { debts, gaps, lines };
}

/**
 * Accounts whose difference (`expected`) the accountant put in with an entry of
 * their own (PERLA-ASIENTOS 7): posted, written by a person, after the initial
 * stock went out, in the month of the first load that is out, and for the
 * exact amount. Another entry of that account says nothing about this one.
 * What covers the difference of one import covers no other: the older ones
 * take theirs first.
 */
async function adjustedByHand(db: Db, run: { id: number; organization_id: number }, debts: readonly PlacedDebt[]): Promise<string[]> {
  const found = await importScopedQueryRaw<{ id: number; period_id: number; entity_id: number; code: string; net: Prisma.Decimal }[]>(
    db,
    importScopedSql`SELECT e."id", e."fiscal_period_id" AS period_id, e."accounting_entity_id" AS entity_id, c."code", SUM(l."debit_amount" - l."credit_amount") AS net
      FROM "accounting_entries" e JOIN "accounting_entry_lines" l ON l."entry_id" = e."id" JOIN "chart_of_accounts" c ON c."id" = l."account_id"
      WHERE ${tenantSql({ organization_id: run.organization_id }, 'e')} AND e."status"::text = 'posted' AND e."entry_type"::text IN ('manual', 'adjustment')
        AND (e."source_type" IS NULL OR e."source_type" = ${MANUAL_SOURCE_TYPE})
        AND e."fiscal_period_id" = ANY(${debts.map((d) => d.period_id)}::int[])
        AND EXISTS (SELECT 1 FROM unnest(${debts.map((d) => d.prefix)}::text[]) AS v(prefix) WHERE starts_with(c."code", v.prefix))
      GROUP BY e."id", c."code" ORDER BY e."id"`,
  );
  if (found.length === 0) return [];
  let free: AdjustmentLine[] = found.map((l) => ({
    entry_id: Number(l.id), period_id: Number(l.period_id), entity_id: Number(l.entity_id), account_code: l.code, net: new Prisma.Decimal(l.net),
  }));
  for (const older of await olderImports(db, run, debts)) {
    const { debts: theirs, gaps } = await rawStockGaps(db, older);
    const asked = adjustableDebts(theirs, gaps);
    if (asked.length > 0 && (await initialStockWayOut(db, older)) === 'none') free = takeAdjustments(asked, free).free;
  }
  return takeAdjustments(debts, free).covered;
}

/** What an entry of the accountant leaves in an account. */
interface AdjustmentLine extends StockLine {
  entry_id: number;
  period_id: number;
  entity_id: number;
}

/** Accounts of `debts` that an entry covers to the cent, and the lines nobody used. */
function takeAdjustments(debts: readonly PlacedDebt[], lines: readonly AdjustmentLine[]): { covered: string[]; free: AdjustmentLine[] } {
  const covered: string[] = [];
  let left = [...debts];
  let free = [...lines];
  for (const id of new Set(lines.map((l) => l.entry_id))) {
    const own = free.filter((l) => l.entry_id === id);
    const asked = left.filter((d) => d.period_id === own[0].period_id && d.entity_id === own[0].entity_id && id > (d.since ?? 0));
    const rest = shareStockLines(asked, own);
    const now = asked.filter((d) => rest.get(d.prefix)!.isZero()).map((d) => d.prefix);
    covered.push(...now);
    left = left.filter((d) => !now.includes(d.prefix));
    free = free.filter((l) => l.entry_id !== id || !now.some((prefix) => l.account_code.startsWith(prefix)));
  }
  return { covered, free };
}

/** Imports made before this one that also took initial loads out of those months, once per family, the first one first. */
async function olderImports(db: Db, run: { id: number; organization_id: number }, debts: readonly PlacedDebt[]): Promise<{ id: number; organization_id: number }[]> {
  const { organization_id } = run;
  const found = await importScopedQueryRaw<{ id: number }[]>(
    db,
    importScopedSql`SELECT DISTINCT i."run_id" AS id FROM "import_run_items" i
      JOIN "import_run_effects" f ON f."item_id" = i."id" AND f."run_id" = i."run_id" AND f."kind" = ${INITIAL_STOCK_REGISTER_EFFECT}
        AND f."compensated_by_ref_id" IS NULL AND f."ref_status" = 'posted'
      JOIN "accounting_entries" e ON e."id" = f."ref_id" AND e."organization_id" = i."organization_id"
      WHERE ${tenantSql({ organization_id }, 'i')} AND i."entity" = ${INITIAL_STOCK_REGISTER} AND e."fiscal_period_id" = ANY(${debts.map((d) => d.period_id)}::int[])
      ORDER BY 1`,
  );
  const [first] = await runFamily(db, run);
  const out = new Set<number>();
  for (const { id } of found) {
    const [original] = await runFamily(db, { id: Number(id), organization_id });
    if (original < first) out.add(original);
  }
  return [...out].sort((a, b) => a - b).map((id) => ({ id, organization_id }));
}

/** Why a period cannot close because of an import (§6.5.1 point 1.3). */
export type InitialStockWait =
  /** It took initial loads out and nothing counts instead: not published yet, or undone and not back. The stock may still be there. `way_out`: when bringing it all back is no way out. */
  | { kind: 'unpublished'; way_out?: string }
  /** Part of what replaced them never loaded (PERLA-U311 Q2). */
  | { kind: 'incomplete'; run_number: number; missing: Prisma.Decimal; way_out: string };

/**
 * How the person puts in what is missing: `continue` = a sheet never had its
 * turn (the load was cut or cancelled); `retry` = it failed; `none` = the 7
 * days are over, so neither those buttons nor the undo are there any more.
 */
type InitialStockWayOut = 'continue' | 'retry' | 'none';

const TURN_OVER = ['applied', 'failed', ...STAGING_IGNORED_TABLE_STATUSES];

const INITIAL_STOCK_WAY_OUT: Readonly<Record<InitialStockWayOut, string>> = {
  continue: 'En el Importador, usa «Continuar» para cargar la hoja que falta, o deshaz la importación',
  retry: 'En el Importador, usa «Corregir ahora» para cargar la hoja que falta o para aceptar la diferencia (deja sus filas por fuera y escribe CARGAR), o deshaz la importación',
  none: 'Ya pasaron los 7 días para reintentar o deshacer: en Contabilidad, anula la reversión de la carga inicial y pide a tu contador que ajuste lo que ya trajeron tus asientos',
};

/**
 * What the sheets of the import, and the close of the month, tell the person
 * to do about a gap. After the 7 days, the stock that was undone must not come
 * back to the books: voiding that reversal would bring goods nobody has
 * (PERLA-ASIENTOS 7). `general`: without figures.
 */
export async function initialStockWayOutText(db: Db, run: { id: number; organization_id: number }, gap: InitialStockGap): Promise<{ message: string; general: string }> {
  const way_out = await initialStockWayOut(db, run);
  if (way_out !== 'none' || !gap.undone) return { message: INITIAL_STOCK_WAY_OUT[way_out], general: INITIAL_STOCK_WAY_OUT[way_out] };
  const what = gap.missing.isNegative() ? 'lo que sobra' : 'el faltante';
  const text = (amount: string, undone: string): string =>
    `Ya pasaron los 7 días para reintentar o deshacer: pide a tu contador un ajuste por ${what}${amount} en la cuenta de inventario (${gap.prefix}), en un solo asiento con fecha de ${gap.month}; con eso podrás cerrar el mes. ` +
    `No anules la reversión de la carga inicial: ese inventario${undone} ya lo deshiciste en bodega y volvería a tus libros sin que lo tengas`;
  return { message: text(` ($${formatAmount(gap.missing.abs())})`, ` ($${formatAmount(gap.undone)})`), general: text('', '') };
}

/**
 * Nothing of the import counts any more, its 7 days are over and only part of
 * the stock was undone: that part must not come back to the books, and the one
 * still in the warehouse must. `null` = it is not that.
 */
async function partlyUndoneText(db: Db, run: { id: number; organization_id: number }, prefix: string): Promise<string | null> {
  const gap = (await initialStockGaps(db, run)).gaps.get(prefix);
  if (!gap?.undone || gap.all_undone || (await initialStockWayOut(db, run)) !== 'none') return null;
  return (
    'Ya pasaron los 7 días para reintentar o deshacer: pide a tu contador que en Contabilidad anule solo la reversión de la carga inicial que sigue en bodega; con eso podrás cerrar el mes. ' +
    `No anules la de lo que ya deshiciste en bodega ($${formatAmount(gap.undone)}): volvería a tus libros sin que lo tengas`
  );
}

async function initialStockWayOut(db: Db, run: { id: number; organization_id: number }, now = new Date()): Promise<InitialStockWayOut> {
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
 * Nothing of the import counts any more, its 7 days are over and the stock was
 * undone: bringing the load back is no way out, and there is no other button
 * (PERLA-ASIENTOS 7). What it misses is the same as with its entries: the ones
 * somebody undid on purpose are not missing. `null` = it is not that, or part
 * of the stock is still in the warehouse without any entry.
 */
async function undoneForGood(db: Db, run: { id: number; organization_id: number }, prefix: string): Promise<InitialStockGap | null> {
  const gap = (await initialStockGaps(db, run)).gaps.get(prefix);
  if (!gap?.undone || (await initialStockWayOut(db, run)) !== 'none') return null;
  const adjusted = !gap.open && !gap.missing.isZero() && !gap.accepted?.eq(gap.missing);
  return gap.open || gap.all_undone || adjusted ? gap : null;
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
      const gap = live.length > 0 ? (await initialStockGaps(db, run)).gaps.get(prefix) : await undoneForGood(db, run, prefix);
      if ((live.length > 0 || gap) && !gap?.open) continue;
      if (gap) wait = { kind: 'incomplete', run_number: Number(number), missing: gap.missing, way_out: (await initialStockWayOutText(db, run, gap)).message };
      else {
        const way_out = await partlyUndoneText(db, run, prefix);
        if (way_out) wait = { kind: 'unpublished', way_out };
      }
    }
    // Somebody may have put them back by hand.
    const chains = await readEntryChains(db, { organization_id, accounting_entity_id: Number(entity_id) }, loads.map((l) => Number(l.entry_id)));
    if ([...chains.values()].some((c) => c.kind === 'reverted')) return wait;
  }
  return null;
}
