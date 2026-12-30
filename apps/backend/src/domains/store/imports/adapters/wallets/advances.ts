import { Prisma } from '@prisma/client';
import { importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import type {
  ImportDecisionOption,
  ImportOpeningAdvancesAnswer,
  ImportOpeningAdvancesDetails,
} from '../../contracts/imports-contract';
import { query, type Db } from '../accounting/accounting-table-reader';
import { formatAmount, formatDay } from '../accounting/opening-balances.plan';

/**
 * Customer advances against the books
 * (odd/tasks/importador-universal.md §18.6.1, PERLA-O6 c; unit u6-09).
 *
 * The balance, or the historical entries, may already bring what the store
 * owes its customers. The question is asked once per ACCOUNT the mapping keys
 * resolve to, for the whole import: two cards on 280505 would each see the
 * same balance and both would match. What is included loads without entry; the
 * rest, with its own. It is not D17: that «Sí» does not speak for advances.
 *
 * Layaway plans (u6-10) join with their own {@link AdvancesPart}. The books
 * are read in `advances-ledger.ts`.
 */

export const advancesColumn = (account_code: string): string => `account:${account_code}`;

type Decimal = Prisma.Decimal;
const D = (value: Prisma.Decimal.Value): Decimal => new Prisma.Decimal(value);
const ZERO = D(0);

/** What this import brings of one kind, in the account its key resolves to. */
export interface AdvancesPart {
  source: 'wallets' | 'layaway';
  account: { code: string; name: string };
  amount: Decimal;
  /** What loads if the books already bring it; absent = `amount`. A plan of after the cut-off stays out, and what it set aside is left for others. */
  included?: Decimal;
  /** Of `amount`, those plans of after the cut-off. */
  late?: Decimal;
  /** Loaded before without entry because the books had it: it takes its share of them. */
  already?: Decimal;
  /** Of `already`, what OTHER imports loaded: the load compares it again, nothing in the books shows it. */
  elsewhere?: Decimal;
}

/** What the books have, or this import will leave, in one account. Credit (+): what is owed to customers. */
export interface AdvancesBooks {
  net: Decimal;
  /** Dates of the balances that count here, AAAA-MM-DD. Empty: only historical entries. */
  opening_dates: string[];
  /** Historical entries move the account up to the cut-off. */
  history: boolean;
}

export interface AdvancesCard {
  column: string;
  options: ImportDecisionOption[];
  suggested: ImportOpeningAdvancesAnswer | null;
  subject: string;
  details: ImportOpeningAdvancesDetails & { message: string; cutoff_date: string; loaded_elsewhere: number; /** Of the plans, what stays out with «Sí»; it is not in `layaway`. */ layaway_left_out: number };
}

/** The answer says that the books already bring the balances of the customers. */
export const includesWallets = (answer: string | undefined): boolean => answer === 'both' || answer === 'wallets';

const LABELS: Readonly<Record<ImportOpeningAdvancesAnswer, string>> = {
  both: 'Sí: incluye los saldos a favor y los planes separe',
  wallets: 'Incluye solo los saldos a favor',
  layaway: 'Incluye solo los planes separe',
  none: 'No: no los incluye',
};

const joined = (parts: readonly string[]): string => parts.join(' y ');

/** The answer says that the books already bring what the layaway plans have paid. */
export const includesLayaway = (answer: string | undefined): boolean => answer === 'both' || answer === 'layaway';

/** One card per account with something to load. An account the books do not touch asks nothing. */
export function advancesCards(parts: readonly AdvancesPart[], books: ReadonlyMap<string, AdvancesBooks>, cutoff_date: string): AdvancesCard[] {
  const byAccount = new Map<string, AdvancesPart[]>();
  for (const part of parts) byAccount.set(part.account.code, [...(byAccount.get(part.account.code) ?? []), part]);
  return [...byAccount].flatMap(([code, own]) => {
    // What was loaded before without entry takes its share, but it asks nothing by itself.
    if (!own.some((p) => p.amount.gt(0))) return [];
    const found = books.get(code);
    return found ? [cardOf(code, own, found, cutoff_date)] : [];
  });
}

function cardOf(code: string, parts: readonly AdvancesPart[], { net, opening_dates, history }: AdvancesBooks, cutoff_date: string): AdvancesCard {
  const of = (source: AdvancesPart['source']): Decimal =>
    parts.filter((p) => p.source === source).reduce((sum, p) => sum.plus(p.amount).plus(p.already ?? 0), ZERO);
  const wallets = of('wallets');
  /** What the plans add with «No». */
  const layaway = of('layaway');
  const already = parts.reduce((sum, p) => sum.plus(p.already ?? 0), ZERO);
  const elsewhere = parts.reduce((sum, p) => sum.plus(p.elsewhere ?? 0), ZERO);
  const total = wallets.plus(layaway);
  const late = parts.reduce((sum, p) => sum.plus(p.late ?? 0), ZERO);
  /** And with «Sí»: not always what is left of the others, they may share the stock. */
  const covered = layaway.plus(parts.reduce((sum, p) => sum.plus(p.included ? p.included.minus(p.amount) : 0), ZERO));
  const name = parts[0].account.name;
  const account = `${code} ${name}`.trim();
  const where = opening_dates.length === 0 ? 'Tus asientos históricos' : history ? 'Tu balance y tus asientos históricos' : 'Tu balance';
  const plural = opening_dates.length === 0 || history;

  const declared: [Exclude<ImportOpeningAdvancesAnswer, 'none'>, Decimal][] = [];
  if (net.gt(0)) {
    if (wallets.gt(0) && covered.gt(0)) declared.push(['both', wallets.plus(covered)]);
    if (wallets.gt(0)) declared.push(['wallets', wallets]);
    if (covered.gt(0)) declared.push(['layaway', covered]);
  }
  // Only «No» is offered: everything loads with its entry, also the plans of after the cut-off.
  const only_no = declared.length === 0;
  const shown = only_no ? layaway : covered;
  const compared = wallets.plus(shown);
  const shares_stock = !only_no && late.gt(0) && !covered.plus(late).eq(layaway);
  const exact = declared.filter(([, amount]) => amount.eq(net));
  const missing: ImportOpeningAdvancesDetails['missing'] = {};
  for (const [answer, amount] of declared) if (amount.gt(net)) missing[answer] = amount.minus(net).toNumber();

  const [each, these, those] = layaway.gt(0) ? ['Cada anticipo', 'estos anticipos', 'esos anticipos'] : ['Cada saldo', 'estos saldos', 'esos saldos'];
  const without = declared.length === 1 ? 'Se cargan sin asiento' : 'Lo incluido se carga sin asiento';
  const options: ImportDecisionOption[] = declared.map(([answer, amount]) => ({
    value: answer,
    label: declared.length === 1 && late.isZero() ? 'Sí: ya los incluye' : LABELS[answer],
    description: (amount.eq(net)
      ? `Coincide exacto. ${without}: tu contabilidad no cambia por ellos.`
      : amount.gt(net)
        ? `Faltan $${formatAmount(amount.minus(net))} en ${code}: al usar ${those}, la cuenta quedaría en contra por ese valor.`
        : `Sobran $${formatAmount(net.minus(amount))} en ${code}: puede haber otros anticipos. ${without}.`) + (late.isZero() ? '' : answer === 'wallets'
        ? ` Los planes separe entran con su asiento, también los que empezaron después del corte ($${formatAmount(late)}).`
        : ` No se cargan $${formatAmount(late)} de planes que empezaron después del corte.`),
  }));
  const loads = total.minus(already);
  options.push({
    value: 'none',
    label: LABELS.none,
    description: net.gt(0)
      ? `${each} entra con su asiento: la cuenta queda en $${formatAmount(net.plus(loads))}.`
      : `${each} entra con su asiento en ${code}. Si tus anticipos están en otra cuenta, corrige antes «Anticipos de clientes» en Contabilidad → Mapeo de cuentas.`,
  });

  const brought = net.gt(0)
    ? `${plural ? 'traen' : 'trae'} $${formatAmount(net)}`
    : net.isZero() ? `no ${plural ? 'traen' : 'trae'} saldo` : `${plural ? 'dejan' : 'deja'} $${formatAmount(net.abs())} en contra`;
  const said = joined([
    ...(wallets.gt(0) ? [`$${formatAmount(wallets)} en saldos a favor`] : []),
    ...(layaway.gt(0) ? [`$${formatAmount(layaway)} en planes separe`] : []),
  ]);
  const other_dates = opening_dates.filter((d) => d !== cutoff_date);
  const message = [
    `${where} ${brought} en ${account}, y esta importación trae ${said}${wallets.gt(0) && layaway.gt(0) ? `: $${formatAmount(total)} en total` : ''}`,
    ...(already.gt(0) ? [`De ellos, $${formatAmount(already)} ya los cargaste sin asiento`] : []),
    ...(late.gt(0) ? [`De los planes separe, $${formatAmount(late)} son de planes que empezaron después del corte (${formatDay(cutoff_date)}): tu contabilidad a esa fecha no puede incluirlos`] : []),
    ...(shares_stock ? [`Comparten inventario con otros: con «Sí» entran $${formatAmount(covered)} de otros planes separe`] : []),
    ...(other_dates.length > 0 ? [`Ojo: tu balance es del ${other_dates.map(formatDay).join(' y del ')} y ${these} son del ${formatDay(cutoff_date)}`] : []),
    net.gt(0) ? `¿Ya ${plural ? 'incluyen' : 'incluye'} estos anticipos de clientes?` : 'Estos anticipos de clientes no están incluidos',
  ].join('. ');

  return {
    column: advancesColumn(code),
    options,
    suggested: exact.length === 1 ? exact[0][0] : null,
    subject: [code, net, wallets, layaway, elsewhere, ...(late.gt(0) ? [late, covered] : [])].map((v) => (typeof v === 'string' ? v : v.toFixed(2))).join('|'),
    details: {
      message,
      account_code: code,
      account_name: name,
      balance: net.toNumber(),
      wallets: wallets.toNumber(),
      // Only what the books may bring: with the plans of after the cut-off, the difference would deny «Coincide exacto».
      layaway: shown.toNumber(),
      total: compared.toNumber(),
      difference: net.minus(compared).toNumber(),
      missing,
      cutoff_date,
      loaded_elsewhere: elsewhere.toNumber(),
      layaway_left_out: only_no ? 0 : late.toNumber(),
    },
  };
}

/** Advances loaded without entry that are still there. */
export interface AdvancesWithoutEntry {
  count: number;
  /** Of `count`, the layaway plans. */
  plans: number;
  amount: Decimal;
}

const ENTITIES: Readonly<Record<AdvancesPart['source'], string>> = { wallets: 'wallets_opening', layaway: 'layaway_opening' };

/**
 * Customer balances and layaway plans that loaded without an entry because
 * the books already brought them. `tenant`: the store, or the organization
 * when it keeps one set of books. The receipt of an old import is purged with
 * its undo window (§3.4): what no longer says its account counts in any of
 * them.
 */
export async function advancesWithoutEntry(
  db: Db,
  tenant: { store_id: number } | { organization_id: number },
  { source, account_codes, run_id, not_run_id, items, not_items }: { source?: AdvancesPart['source']; account_codes?: readonly string[]; run_id?: number; not_run_id?: number; items?: readonly number[]; not_items?: readonly number[] } = {},
): Promise<AdvancesWithoutEntry> {
  const entities = source ? [ENTITIES[source]] : Object.values(ENTITIES);
  const [found] = await query<{ count: number; plans: number; amount: unknown }>(
    db,
    importScopedSql`SELECT COUNT(*)::int AS count, (COUNT(*) FILTER (WHERE i."entity" = ${ENTITIES.layaway}))::int AS plans, SUM(f."amount")::text AS amount
      FROM "import_run_effects" f JOIN "import_run_items" i ON i."id" = f."item_id" AND i."run_id" = f."run_id"
      WHERE ${tenantSql(tenant, 'i')} AND i."entity" = ANY(${entities}::text[]) AND i."revert_status" <> 'reverted'
        AND f."kind" = 'accounting_entry' AND f."ref_status" = 'skipped_by_decision'
        ${account_codes === undefined ? Prisma.empty : Prisma.sql`AND (i."receipt" ->> 'account_code' IS NULL OR i."receipt" ->> 'account_code' = ANY(${[...account_codes]}::text[]))`}
        ${run_id === undefined ? Prisma.empty : Prisma.sql`AND i."run_id" = ${run_id}`}
        ${not_run_id === undefined ? Prisma.empty : Prisma.sql`AND i."run_id" <> ${not_run_id}`}
        ${items === undefined ? Prisma.empty : Prisma.sql`AND i."id" = ANY(${items.map(BigInt)}::bigint[])`}
        ${not_items === undefined ? Prisma.empty : Prisma.sql`AND i."id" <> ALL(${not_items.map(BigInt)}::bigint[])`}`,
  );
  return { count: Number(found?.count ?? 0), plans: Number(found?.plans ?? 0), amount: D((found?.amount as string | null) ?? 0) };
}

/** «3 saldos a favor de clientes y 2 planes separe». */
export function advancesNamed({ count, plans }: Pick<AdvancesWithoutEntry, 'count' | 'plans'>): string {
  const wallets = count - plans;
  return joined([
    ...(wallets > 0 ? [wallets === 1 ? '1 saldo a favor de un cliente' : `${wallets.toLocaleString('es-CO')} saldos a favor de clientes`] : []),
    ...(plans > 0 ? [plans === 1 ? '1 plan separe' : `${plans.toLocaleString('es-CO')} planes separe`] : []),
  ]);
}

/** «3 saldos a favor de clientes se cargaron sin asiento»; `amount` only for who can open the books. */
export const advancesWithoutEntryText = (found: AdvancesWithoutEntry, may_read = true): string =>
  `${advancesNamed(found)} se ${found.count === 1 ? 'cargó' : 'cargaron'} sin asiento${may_read ? `, por $${formatAmount(found.amount)},` : ''}`;
