import { Prisma } from '@prisma/client';

/**
 * Double count of an opening balance loaded AFTER the entries of the initial
 * stock, of the opening receivables and payables, of the customer balances or of the layaway plans
 * (odd/tasks/importador-universal.md §6.4, §18.6.1; u3-12, u6-09, u6-10). Pure: no database, no texts.
 *
 * Those entries use the account of each mapping key (1435, 3105…); the balance
 * brings the leaves of the accountant (143505, 310505…). Each recorded account
 * is attributed to ONE leaf of the file by the plan of accounts, never by a
 * fixed code. When the plan cannot tell which one, the person says it.
 *
 * Matrix of the cases (the first ones never get here):
 *
 *   | What is in the books                         | What happens             |
 *   |----------------------------------------------|--------------------------|
 *   | Stock or portfolio, no balance               | they post their entries  |
 *   | Stock or portfolio with a balance in the run | card D17, never this one |
 *   | Stock or portfolio after a live balance      | card D17                 |
 *   | Balance after those entries                  | this rule                |
 *   | Advances¹ with or after a balance            | card of the advances     |
 *   | Balance after advances¹                      | this rule                |
 *
 * ¹ Customer balances and layaway plans.
 */

type Decimal = Prisma.Decimal;
const ZERO = new Prisma.Decimal(0);

/** Answer of the selector of one account. */
export const NOT_IN_FILE = 'not_in_file';

/** `advances`: balances in favour of customers; `layaway`: what the layaway plans have paid. */
export type RecordedSource = 'stock' | 'portfolio' | 'advances' | 'layaway';

/** What the previous entries left in one account, per third party. Debit (+), credit (−). */
export interface RecordedAmount {
  account_code: string;
  account_name: string;
  source: RecordedSource;
  third_party_tax_id: string | null;
  third_party_name: string | null;
  net: Decimal;
  /** AAAA-MM-DD of the latest of those entries. */
  until?: string;
}

/** One row of the balance that would load. */
export interface BalanceRow {
  code: string;
  net: Decimal;
  third_party_tax_id: string | null;
}

export interface RecordedAccount {
  code: string;
  name: string;
  net: Decimal;
  sources: ReadonlySet<RecordedSource>;
  /** Leaves of the file below it or, without any, the ones of its same 4 digits: the options of its selector. */
  options: string[];
  /** Leaf of the file it is compared with; `null` = none yet, or not in the file. */
  leaf: string | null;
  /** `asks`: only the person can tell. `absent`: the person said it is not in the file. */
  how: 'same' | 'only_below' | 'chosen' | 'absent' | 'asks';
}

export interface ComparedLeaf {
  code: string;
  file: Decimal;
  recorded: Decimal;
  loads: Decimal;
  from: string[];
  /** The balance brought less than what was recorded: the leaf loads on the other side. */
  contrary: boolean;
}

/** Whether `code` hangs from `above`: by its digits or by its parents in the plan. */
export function isBelow(code: string, above: string, parentOf: (code: string) => string | null | undefined): boolean {
  if (code === above) return false;
  if (code.startsWith(above)) return true;
  const seen = new Set<string>([code]);
  for (let at = parentOf(code); at && !seen.has(at); at = parentOf(at)) {
    if (at === above) return true;
    seen.add(at);
  }
  return false;
}

/** Digits of the account two subaccounts of the same thing share (143501 and 143505). */
export const ACCOUNT_GROUP_DIGITS = 4;
export const sameGroup = (code: string, other: string): boolean =>
  code.length >= ACCOUNT_GROUP_DIGITS && other.length >= ACCOUNT_GROUP_DIGITS && code.slice(0, ACCOUNT_GROUP_DIGITS) === other.slice(0, ACCOUNT_GROUP_DIGITS);

/**
 * Each recorded account against the leaves of the file:
 * 1. it is one of them → that one;
 * 2. only one hangs from it → that one («1435 se compara con 143505»);
 * 3. several or none → `asks`, until `chosen` names a leaf or {@link NOT_IN_FILE}.
 * `empty`: leaves the file brings at zero. They answer for an account when no
 * leaf with a balance does, and are offered when the person has to say it.
 * Without any below, the ones that share its 4 digits are offered (143501 for
 * 143505, PERLA-CARTERA N2): the person picks, also when there is only one.
 */
export function attributeRecorded(
  recorded: readonly RecordedAmount[],
  leaves: Iterable<string>,
  parentOf: (code: string) => string | null | undefined,
  chosen: (code: string) => string | null | undefined,
  empty: readonly string[] = [],
): RecordedAccount[] {
  const file = [...new Set(leaves)].sort();
  const all = [...new Set([...file, ...empty])].sort();
  const known = new Set(all);
  const byCode = new Map<string, RecordedAmount[]>();
  for (const amount of recorded) {
    if (amount.net.isZero()) continue;
    byCode.set(amount.account_code, [...(byCode.get(amount.account_code) ?? []), amount]);
  }
  return [...byCode].sort(([a], [b]) => a.localeCompare(b)).map(([code, amounts]) => {
    const own = {
      code,
      name: amounts[0].account_name,
      net: amounts.reduce((sum, a) => sum.plus(a.net), ZERO),
      sources: new Set(amounts.map((a) => a.source)),
    };
    if (known.has(code)) return { ...own, options: [], leaf: code, how: 'same' };
    const below = file.filter((leaf) => isBelow(leaf, code, parentOf));
    const options = all.filter((leaf) => isBelow(leaf, code, parentOf));
    const only = below.length === 1 ? below[0] : options.length === 1 ? options[0] : null;
    if (only) return { ...own, options, leaf: only, how: 'only_below' };
    if (options.length === 0) options.push(...all.filter((leaf) => sameGroup(leaf, code)));
    const answer = chosen(code);
    if (answer === NOT_IN_FILE) return { ...own, options, leaf: null, how: 'absent' };
    if (answer && options.includes(answer)) return { ...own, options, leaf: answer, how: 'chosen' };
    return { ...own, options, leaf: null, how: 'asks' };
  });
}

/** «En el archivo · Ya registrado · Se carga» of every leaf an account was attributed to. */
export function compareLeaves(accounts: readonly RecordedAccount[], rows: readonly BalanceRow[]): ComparedLeaf[] {
  const out = new Map<string, ComparedLeaf>();
  for (const account of accounts) {
    if (account.leaf === null) continue;
    const leaf = out.get(account.leaf);
    if (leaf) {
      leaf.recorded = leaf.recorded.plus(account.net);
      leaf.from.push(account.code);
    } else {
      out.set(account.leaf, { code: account.leaf, file: ZERO, recorded: account.net, loads: ZERO, from: [account.code], contrary: false });
    }
  }
  for (const row of rows) {
    const leaf = out.get(row.code);
    if (leaf) leaf.file = leaf.file.plus(row.net);
  }
  return [...out.values()].sort((a, b) => a.code.localeCompare(b.code)).map((leaf) => {
    const loads = leaf.file.minus(leaf.recorded);
    return { ...leaf, loads, contrary: !loads.isZero() && !leaf.file.isZero() && loads.isNegative() !== leaf.file.isNegative() };
  });
}

export interface DiscountedRow<R extends BalanceRow> {
  row: R;
  net: Decimal;
}
/** What is taken out of a leaf that has no row for that third party. */
export interface DiscountLine {
  code: string;
  net: Decimal;
  third_party_tax_id: string | null;
  third_party_name: string | null;
}

/**
 * `file − recorded` of every leaf, keeping whose balance is whose: what was
 * recorded for a third party comes out of its row; without one, of the row of
 * the leaf without third party; without that either, it is a line of its own.
 * `keyOf` makes two spellings of one tax id the same.
 */
export function discountRecorded<R extends BalanceRow>(
  rows: readonly R[],
  accounts: readonly RecordedAccount[],
  recorded: readonly RecordedAmount[],
  keyOf: (tax_id: string | null) => string | null,
): { rows: DiscountedRow<R>[]; lines: DiscountLine[] } {
  const leafOf = new Map(accounts.flatMap((a) => (a.leaf === null ? [] : [[a.code, a.leaf] as const])));
  const nets = new Map<R, Decimal>(rows.map((r) => [r, r.net]));
  const lines = new Map<string, DiscountLine>();
  const byLeaf = new Map<string, R[]>();
  for (const row of rows) byLeaf.set(row.code, [...(byLeaf.get(row.code) ?? []), row]);
  for (const amount of recorded) {
    const code = leafOf.get(amount.account_code);
    if (!code || amount.net.isZero()) continue;
    const party = keyOf(amount.third_party_tax_id);
    const own = byLeaf.get(code) ?? [];
    const row =
      (party && own.find((r) => keyOf(r.third_party_tax_id) === party)) ||
      own.find((r) => keyOf(r.third_party_tax_id) === null) ||
      // One row and one amount without third party: nothing else it could be.
      (!party && own.length === 1 ? own[0] : null);
    if (row) {
      nets.set(row, nets.get(row)!.minus(amount.net));
      continue;
    }
    const key = `${code}|${party ?? ''}`;
    const line = lines.get(key) ?? { code, net: ZERO, third_party_tax_id: amount.third_party_tax_id, third_party_name: amount.third_party_name };
    lines.set(key, { ...line, net: line.net.minus(amount.net) });
  }
  return {
    rows: rows.map((row) => ({ row, net: nets.get(row)! })),
    lines: [...lines.values()].filter((l) => !l.net.isZero()),
  };
}
