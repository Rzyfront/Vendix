import { Prisma } from '@prisma/client';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { EntityScope } from './entry-periods';
import { readEntryChains } from './entry-reversal-chain';

/**
 * Opening portfolio against historical entries (PERLA-O6 c.9, PERLA-CARTERA
 * Q4; u5-33): both may bring what customers owe, or what is owed to suppliers,
 * up to the cut-off. The one that arrives second asks, with the balance of the
 * first in sight; nothing is reverted by itself. The account is compared by
 * its 4 digits: 130505 in the entries and 130510 in the mapping are the same
 * portfolio.
 *
 * Answers of the `portfolio_overlap` card. The amounts go in the value, so
 * with others the card asks again:
 *
 * - of the portfolio: `included:<entries>:<documents>` (the entries, without
 *   what other loads used, and every sheet of the import that counts on them;
 *   they already
 *   have it: the documents load without one) or `post:<entries>` (with their
 *   entry);
 * - of the entries: `exclude` or `load:<account>=<net>/<portfolio>+…`.
 */
export const PORTFOLIO_OVERLAP_KIND = 'portfolio_overlap';
export const PORTFOLIO_PREFIX_DIGITS = 4;

const INCLUDED = /^included:(-?\d+\.\d{2}):(\d+\.\d{2})$/;
const POST = /^post:(-?\d+\.\d{2})$/;
const LOAD = 'load:';

export const portfolioIncludedValue = (entries: Prisma.Decimal, documents: Prisma.Decimal): string => `included:${entries.toFixed(2)}:${documents.toFixed(2)}`;
export const portfolioPostValue = (entries: Prisma.Decimal): string => `post:${entries.toFixed(2)}`;
export const portfolioLoadValue = (found: readonly { prefix: string; net: Prisma.Decimal; amount: Prisma.Decimal }[]): string =>
  `${LOAD}${found.map((n) => `${n.prefix}=${n.net.toFixed(2)}/${n.amount.toFixed(2)}`).join('+')}`;

/** Whether the answer asks to type CARGAR: it counts something twice, or leaves a difference. */
export function isTypedPortfolioChoice(value: string): boolean {
  if (value.startsWith(LOAD)) return true;
  const [, entries, documents] = INCLUDED.exec(value) ?? [];
  if (entries !== undefined) return entries !== documents;
  const [, posted] = POST.exec(value) ?? [];
  return posted !== undefined && new Prisma.Decimal(posted).gt(0);
}

/** «Sí: cargarla sin asiento»: it counts on the historical entries. */
export const isIncludedPortfolioChoice = (value: string | undefined): boolean => value !== undefined && INCLUDED.test(value);

type Db = Prisma.TransactionClient;
export const HISTORICAL_SOURCE = 'import_journal';
type PortfolioSource = 'import_opening_receivable' | 'import_opening_payable' | 'import_opening_wallet' | 'import_opening_layaway';
const PORTFOLIO_LABELS: Readonly<Record<PortfolioSource, string>> = {
  import_opening_receivable: 'Cuentas por cobrar',
  import_opening_payable: 'Cuentas por pagar',
  import_opening_wallet: 'Saldos a favor de clientes',
  import_opening_layaway: 'Planes separe',
};
/** Advances of customers: what they are called when the text speaks to the person. */
export type PortfolioAdvances = 'wallets' | 'layaway';
const ADVANCES_OF: Readonly<Partial<Record<PortfolioSource, PortfolioAdvances>>> = { import_opening_wallet: 'wallets', import_opening_layaway: 'layaway' };
/** «tu cartera», «tus saldos a favor», «tus planes separe». */
export const portfolioOwnName = (advances: PortfolioAdvances | null): string =>
  advances === 'wallets' ? 'tus saldos a favor' : advances === 'layaway' ? 'tus planes separe' : 'tu cartera';

/** What historical entries leave in the accounts of a portfolio. */
export interface PortfolioHistory {
  /** Debit − credit. */
  net: Prisma.Decimal;
  /** Exact codes they move, in order. */
  accounts: string[];
}

export function addHistory(a: PortfolioHistory | null, b: PortfolioHistory | null): PortfolioHistory | null {
  if (!a || !b) return a ?? b;
  return { net: a.net.plus(b.net), accounts: [...new Set([...a.accounts, ...b.accounts])].sort() };
}

/**
 * Same portfolio, another exact account (130505 and 130510): the total of the
 * 4 digits is right, but what is collected or paid goes to the other one.
 * Empty when every account of the entries is one of the portfolio.
 * `advances`: it speaks of balances in favour of customers, or of layaway plans.
 */
export function otherAccountsText(entries: readonly string[], portfolio: readonly string[], advances: PortfolioAdvances | null = null): string {
  const others = entries.filter((code) => !portfolio.includes(code));
  if (others.length === 0 || portfolio.length === 0) return '';
  const whose = portfolioOwnName(advances);
  const uses = advances === 'wallets' ? 'lo que tus clientes usen de ellos irá' : advances === 'layaway' ? 'los abonos y las entregas irán' : 'los cobros y pagos irán';
  return `Tus asientos usan la cuenta ${others.join(', ')} y ${whose} la ${portfolio.join(', ')}: ${uses} a la de ${whose}`;
}

/** What the live historical entries leave in the accounts of `prefix` up to `until`. `null` = none of them moves it. */
export async function historyOfPortfolio(db: Db, scope: EntityScope, prefix: string, until: string): Promise<PortfolioHistory | null> {
  const rows = await importScopedQueryRaw<{ id: number | null; accounts: string[]; net: Prisma.Decimal }[]>(
    db,
    // The posted ones in one figure; of a voided one, only its chain says whether it counts.
    importScopedSql`SELECT CASE WHEN e."status"::text = 'voided' THEN e."id" END AS id, array_agg(DISTINCT c."code"::text) AS accounts, SUM(l."debit_amount" - l."credit_amount") AS net
      FROM "accounting_entries" e JOIN "accounting_entry_lines" l ON l."entry_id" = e."id" JOIN "chart_of_accounts" c ON c."id" = l."account_id"
      WHERE ${tenantSql({ organization_id: scope.organization_id }, 'e')} AND e."accounting_entity_id" = ${scope.accounting_entity_id}
        AND e."source_type" = ${HISTORICAL_SOURCE} AND e."status"::text IN ('posted', 'voided')
        AND e."entry_date" < ${until}::date + 1 AND starts_with(c."code", ${prefix})
      GROUP BY 1`,
  );
  const live = await liveOf(db, scope, rows);
  return live.map((r): PortfolioHistory => ({ net: new Prisma.Decimal(r.net), accounts: [...r.accounts].sort() })).reduce<PortfolioHistory | null>(addHistory, null);
}

/** Opening portfolio, balances in favour of customers (u6-09) or layaway plans (u6-10), in the books with their own entries. */
export interface LivePortfolio {
  /** 4 digits of the portfolio; of the advances of customers the whole code: their group has other advances. */
  prefix: string;
  /** Exact codes it is in, in order. */
  accounts: string[];
  /** «Cuentas por cobrar» / «Cuentas por pagar» / «Saldos a favor de clientes» / «Planes separe». */
  label: string;
  /** Advances of customers, not portfolio. */
  advances: PortfolioAdvances | null;
  /** Latest cut-off, AAAA-MM-DD. */
  until: string;
  /** What it opened, on its own side. */
  amount: Prisma.Decimal;
  /** Side of the account: what the entries leave there is read the same way. */
  side: 'debit' | 'credit';
}

/** Portfolio that other imports loaded with its entry and still counts, by account. */
export async function livePortfolio(db: Db, scope: EntityScope): Promise<LivePortfolio[]> {
  const rows = await importScopedQueryRaw<{ id: number | null; source: PortfolioSource; prefix: string; accounts: string[]; until: string; net: Prisma.Decimal }[]>(
    db,
    // The other line of each entry is the opening equity.
    importScopedSql`SELECT CASE WHEN e."status"::text = 'voided' THEN e."id" END AS id, e."source_type" AS source,
        CASE WHEN e."source_type" IN ('import_opening_wallet', 'import_opening_layaway') THEN c."code" ELSE left(c."code", ${PORTFOLIO_PREFIX_DIGITS}::int) END AS prefix,
        array_agg(DISTINCT c."code"::text) AS accounts, to_char(MAX(e."entry_date"), 'YYYY-MM-DD') AS until, SUM(l."debit_amount" + l."credit_amount") AS net
      FROM "accounting_entries" e JOIN "accounting_entry_lines" l ON l."entry_id" = e."id" JOIN "chart_of_accounts" c ON c."id" = l."account_id"
      WHERE ${tenantSql({ organization_id: scope.organization_id }, 'e')} AND e."accounting_entity_id" = ${scope.accounting_entity_id}
        AND e."status"::text IN ('posted', 'voided')
        AND ((e."source_type" = 'import_opening_receivable' AND l."debit_amount" > 0) OR (e."source_type" IN ('import_opening_payable', 'import_opening_wallet', 'import_opening_layaway') AND l."credit_amount" > 0))
      GROUP BY 1, 2, 3`,
  );
  const out = new Map<string, LivePortfolio>();
  for (const r of await liveOf(db, scope, rows)) {
    const receivable = r.source === 'import_opening_receivable';
    const key = `${r.source}|${r.prefix}`;
    const own = out.get(key);
    out.set(key, {
      prefix: r.prefix,
      accounts: [...new Set([...(own?.accounts ?? []), ...r.accounts])].sort(),
      label: PORTFOLIO_LABELS[r.source],
      advances: ADVANCES_OF[r.source] ?? null,
      side: receivable ? 'debit' : 'credit',
      until: own && own.until > r.until ? own.until : r.until,
      amount: new Prisma.Decimal(r.net).plus(own?.amount ?? 0),
    });
  }
  return [...out.values()].sort((a, b) => a.prefix.localeCompare(b.prefix));
}

/** Rows without `id` are posted; the others count by the end of their chain. */
async function liveOf<T extends { id: number | null }>(db: Db, scope: EntityScope, rows: readonly T[]): Promise<T[]> {
  const chains = await readEntryChains(db, scope, rows.flatMap((r) => (r.id === null ? [] : [Number(r.id)])));
  return rows.filter((r) => r.id === null || chains.get(Number(r.id))?.kind === 'live');
}

/**
 * Documents of the portfolio that loaded without an entry because the
 * historical entries of these books already had them, and are still there.
 * `run_id`: only the ones of that import. `moved_by`: only the ones whose
 * account is moved by these items of historical entries, in every store that
 * keeps the same books. `books`: what other loads already used of the balance
 * the entries leave in an account (u5-39).
 */
export async function portfolioInsideHistory(
  db: Db,
  tenant: { store_id: number } | { organization_id: number },
  { run_id, items, moved_by, books, other_than, table_id }: {
    run_id?: number;
    items?: readonly number[];
    moved_by?: readonly number[];
    /** Only the ones of that account of 4 digits, in every store that keeps that accounting. */
    books?: { accounting_entity_id: number; prefix: string };
    /** Every import but this one. */
    other_than?: number;
    table_id?: string;
  } = {},
): Promise<{ documents: number; amount: Prisma.Decimal }> {
  const [found] = await importScopedQueryRaw<{ documents: number; amount: Prisma.Decimal | null }[]>(
    db,
    importScopedSql`SELECT COUNT(*)::int AS documents, SUM(f."amount") AS amount
      FROM "import_run_effects" f JOIN "import_run_items" i ON i."id" = f."item_id" AND i."run_id" = f."run_id"
      WHERE ${tenantSql(tenant, 'i')} AND i."entity" IN ('receivables_opening', 'payables_opening') AND i."revert_status" <> 'reverted'
        AND f."kind" = 'accounting_entry' AND f."ref_status" = 'skipped_by_decision'
        ${run_id === undefined ? Prisma.empty : Prisma.sql`AND i."run_id" = ${run_id}`}
        ${items === undefined ? Prisma.empty : Prisma.sql`AND i."id" = ANY(${items.map(BigInt)}::bigint[])`}
        ${other_than === undefined ? Prisma.empty : Prisma.sql`AND i."run_id" <> ${other_than}`}
        ${table_id === undefined ? Prisma.empty : Prisma.sql`AND i."table_id" = ${BigInt(table_id)}`}
        ${books === undefined ? Prisma.empty : Prisma.sql`AND EXISTS (SELECT 1 FROM "accounting_entities" n
          WHERE n."id" = ${books.accounting_entity_id} AND n."organization_id" = i."organization_id" AND (n."store_id" IS NULL OR n."store_id" = i."store_id"))`}
        AND EXISTS (SELECT 1 FROM "import_decisions" d WHERE d."run_id" = i."run_id" AND d."table_id" = i."table_id" AND d."kind" = ${PORTFOLIO_OVERLAP_KIND}
          AND d."status" = 'resolved' AND starts_with(COALESCE(d."chosen" ->> 'value', d."chosen" #>> '{}'), 'included:')
          ${books === undefined ? Prisma.empty : Prisma.sql`AND d."suggested" #>> '{details,account}' = ${books.prefix}`}
          ${moved_by === undefined ? Prisma.empty : Prisma.sql`AND EXISTS (SELECT 1 FROM "import_run_items" h
            JOIN "accounting_entries" e ON e."id" = h."entity_id" AND e."organization_id" = i."organization_id"
            JOIN "accounting_entities" n ON n."id" = e."accounting_entity_id" AND (n."store_id" IS NULL OR n."store_id" = i."store_id")
            JOIN "accounting_entry_lines" l ON l."entry_id" = e."id" JOIN "chart_of_accounts" c ON c."id" = l."account_id"
            WHERE h."id" = ANY(${moved_by.map(BigInt)}::bigint[]) AND h."organization_id" = i."organization_id" AND h."entity" = 'journal_entries'
              AND starts_with(c."code", d."suggested" #>> '{details,account}'))`})`,
  );
  return { documents: Number(found?.documents ?? 0), amount: new Prisma.Decimal(found?.amount ?? 0) };
}
