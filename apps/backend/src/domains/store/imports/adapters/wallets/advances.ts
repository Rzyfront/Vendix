import { Prisma } from '@prisma/client';
import { importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import type {
  ImportDecisionKind,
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
 * Layaway plans (u6-10) join with their own {@link AdvancesPart}: the card
 * already adds, compares and offers them.
 */

export const ADVANCES_KIND = 'opening_includes_advances' satisfies ImportDecisionKind;
export const advancesColumn = (account_code: string): string => `account:${account_code}`;

type Decimal = Prisma.Decimal;
const D = (value: Prisma.Decimal.Value): Decimal => new Prisma.Decimal(value);
const ZERO = D(0);

/** What this import brings of one kind, in the account its key resolves to. */
export interface AdvancesPart {
  source: 'wallets' | 'layaway';
  account: { code: string; name: string };
  amount: Decimal;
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
  details: ImportOpeningAdvancesDetails & { message: string; cutoff_date: string; loaded_elsewhere: number };
}

/** The answer says that the books already bring the balances of the customers. */
export const includesWallets = (answer: string | undefined): boolean => answer === 'both' || answer === 'wallets';

/** Whether that answer asks to type CARGAR: the books have less than what it declares. */
export const isTypedAdvancesChoice = (value: string, details: unknown): boolean => {
  const missing = (details as { missing?: Record<string, unknown> } | null | undefined)?.missing;
  return Number(missing?.[value] ?? 0) > 0;
};

const LABELS: Readonly<Record<ImportOpeningAdvancesAnswer, string>> = {
  both: 'Sí: incluye los saldos a favor y los planes separe',
  wallets: 'Incluye solo los saldos a favor',
  layaway: 'Incluye solo los planes separe',
  none: 'No: no los incluye',
};

const joined = (parts: readonly string[]): string => parts.join(' y ');

/** One card per account with something to load. An account the books do not touch asks nothing. */
export function advancesCards(parts: readonly AdvancesPart[], books: ReadonlyMap<string, AdvancesBooks>, cutoff_date: string): AdvancesCard[] {
  const byAccount = new Map<string, AdvancesPart[]>();
  for (const part of parts) if (part.amount.gt(0)) byAccount.set(part.account.code, [...(byAccount.get(part.account.code) ?? []), part]);
  return [...byAccount].flatMap(([code, own]) => {
    const found = books.get(code);
    return found ? [cardOf(code, own, found, cutoff_date)] : [];
  });
}

function cardOf(code: string, parts: readonly AdvancesPart[], { net, opening_dates, history }: AdvancesBooks, cutoff_date: string): AdvancesCard {
  const of = (source: AdvancesPart['source']): Decimal =>
    parts.filter((p) => p.source === source).reduce((sum, p) => sum.plus(p.amount).plus(p.already ?? 0), ZERO);
  const wallets = of('wallets');
  const layaway = of('layaway');
  const already = parts.reduce((sum, p) => sum.plus(p.already ?? 0), ZERO);
  const elsewhere = parts.reduce((sum, p) => sum.plus(p.elsewhere ?? 0), ZERO);
  const total = wallets.plus(layaway);
  const name = parts[0].account.name;
  const account = `${code} ${name}`.trim();
  const where = opening_dates.length === 0 ? 'Tus asientos históricos' : history ? 'Tu balance y tus asientos históricos' : 'Tu balance';
  const plural = opening_dates.length === 0 || history;

  const declared: [Exclude<ImportOpeningAdvancesAnswer, 'none'>, Decimal][] = [];
  if (net.gt(0)) {
    if (wallets.gt(0) && layaway.gt(0)) declared.push(['both', total]);
    if (wallets.gt(0)) declared.push(['wallets', wallets]);
    if (layaway.gt(0)) declared.push(['layaway', layaway]);
  }
  const exact = declared.filter(([, amount]) => amount.eq(net));
  const missing: ImportOpeningAdvancesDetails['missing'] = {};
  for (const [answer, amount] of declared) if (amount.gt(net)) missing[answer] = amount.minus(net).toNumber();

  const without = declared.length === 1 ? 'Se cargan sin asiento' : 'Lo incluido se carga sin asiento';
  const options: ImportDecisionOption[] = declared.map(([answer, amount]) => ({
    value: answer,
    label: declared.length === 1 ? 'Sí: ya los incluye' : LABELS[answer],
    description: amount.eq(net)
      ? `Coincide exacto. ${without}: tu contabilidad no cambia por ellos.`
      : amount.gt(net)
        ? `Faltan $${formatAmount(amount.minus(net))} en ${code}: al usar esos saldos, la cuenta quedaría en contra por ese valor.`
        : `Sobran $${formatAmount(net.minus(amount))} en ${code}: puede haber otros anticipos. ${without}.`,
  }));
  const loads = total.minus(already);
  options.push({
    value: 'none',
    label: LABELS.none,
    description: net.gt(0)
      ? `Cada saldo entra con su asiento: la cuenta queda en $${formatAmount(net.plus(loads))}.`
      : `Cada saldo entra con su asiento en ${code}. Si tus anticipos están en otra cuenta, corrige antes «Anticipos de clientes» en Contabilidad → Mapeo de cuentas.`,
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
    ...(other_dates.length > 0 ? [`Ojo: tu balance es del ${other_dates.map(formatDay).join(' y del ')} y estos saldos son del ${formatDay(cutoff_date)}`] : []),
    net.gt(0) ? `¿Ya ${plural ? 'incluyen' : 'incluye'} estos anticipos de clientes?` : 'Estos anticipos de clientes no están incluidos',
  ].join('. ');

  return {
    column: advancesColumn(code),
    options,
    suggested: exact.length === 1 ? exact[0][0] : null,
    subject: [code, net, wallets, layaway, elsewhere].map((v) => (typeof v === 'string' ? v : v.toFixed(2))).join('|'),
    details: {
      message,
      account_code: code,
      account_name: name,
      balance: net.toNumber(),
      wallets: wallets.toNumber(),
      layaway: layaway.toNumber(),
      total: total.toNumber(),
      difference: net.minus(total).toNumber(),
      missing,
      cutoff_date,
      loaded_elsewhere: elsewhere.toNumber(),
    },
  };
}

/** Balances loaded without entry that are still there. */
export interface AdvancesWithoutEntry {
  count: number;
  amount: Decimal;
}

/**
 * Customer balances that loaded without an entry because the books already
 * brought them. `tenant`: the store, or the organization when it keeps one
 * set of books. The receipt of an old import is purged with its undo window
 * (§3.4): what no longer says its account counts in any of them.
 */
export async function advancesWithoutEntry(
  db: Db,
  tenant: { store_id: number } | { organization_id: number },
  { account_codes, run_id, not_run_id, items, not_items }: { account_codes?: readonly string[]; run_id?: number; not_run_id?: number; items?: readonly number[]; not_items?: readonly number[] } = {},
): Promise<AdvancesWithoutEntry> {
  const [found] = await query<{ count: number; amount: unknown }>(
    db,
    importScopedSql`SELECT COUNT(*)::int AS count, SUM(f."amount")::text AS amount
      FROM "import_run_effects" f JOIN "import_run_items" i ON i."id" = f."item_id" AND i."run_id" = f."run_id"
      WHERE ${tenantSql(tenant, 'i')} AND i."entity" = 'wallets_opening' AND i."revert_status" <> 'reverted'
        AND f."kind" = 'accounting_entry' AND f."ref_status" = 'skipped_by_decision'
        ${account_codes === undefined ? Prisma.empty : Prisma.sql`AND (i."receipt" ->> 'account_code' IS NULL OR i."receipt" ->> 'account_code' = ANY(${[...account_codes]}::text[]))`}
        ${run_id === undefined ? Prisma.empty : Prisma.sql`AND i."run_id" = ${run_id}`}
        ${not_run_id === undefined ? Prisma.empty : Prisma.sql`AND i."run_id" <> ${not_run_id}`}
        ${items === undefined ? Prisma.empty : Prisma.sql`AND i."id" = ANY(${items.map(BigInt)}::bigint[])`}
        ${not_items === undefined ? Prisma.empty : Prisma.sql`AND i."id" <> ALL(${not_items.map(BigInt)}::bigint[])`}`,
  );
  return { count: Number(found?.count ?? 0), amount: D((found?.amount as string | null) ?? 0) };
}

/** «3 saldos a favor de clientes se cargaron sin asiento»; `amount` only for who can open the books. */
export const advancesWithoutEntryText = ({ count, amount }: AdvancesWithoutEntry, may_read = true): string =>
  `${count === 1 ? '1 saldo a favor de un cliente se cargó' : `${count.toLocaleString('es-CO')} saldos a favor de clientes se cargaron`} sin asiento${may_read ? `, por $${formatAmount(amount)},` : ''}`;
