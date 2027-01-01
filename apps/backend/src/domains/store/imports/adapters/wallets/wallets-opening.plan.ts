import { Prisma } from '@prisma/client';
import { ENTRY_TOTAL_MAX } from '../../../accounting/journal-entries/journal-entries.service';
import type { FieldSpec, ImportDecisionKind, ImportRowIssue, ImportStagingRow } from '../../contracts/imports-contract';
import { parseNumberCell } from '../../normalize/value-parsers';
import type { ImportTargetCard } from '../../staging/staging.types';
import { PARTY_TAX_ID_TOO_LONG, partyTaxId, partyTaxIdTooLong } from '../accounting/accounting-table-reader';
import { OPENING_VALUES, formatAmount, mappingError, markOf, type OpeningCutoff } from '../accounting/opening-balances.plan';
import {
  RECEIVABLES_OPENING_FIELDS,
  matchParty,
  missingPartiesCard,
  partyIndex,
  partyNameKey,
  type AnsweredRepeats,
  type PortfolioParty,
  type PortfolioTexts,
} from '../accounting/receivables-opening.import-target';

/**
 * Rules of the balances in favour of customers
 * (odd/tasks/importador-universal.md §18.6.1, unit u6-09). Pure: no database.
 * The preview and the load decide with them.
 */

type Decimal = Prisma.Decimal;
const D = (value: Prisma.Decimal.Value): Decimal => new Prisma.Decimal(value);
const ZERO = D(0);

const byKey = (key: string): FieldSpec => RECEIVABLES_OPENING_FIELDS.find((f) => f.key === key)!;
export const WALLETS_OPENING_FIELDS: readonly FieldSpec[] = [
  byKey('party_tax_id'),
  { ...byKey('party_name'), synonyms: ['cliente', 'nombre cliente', 'nombre del cliente', 'razon social', 'razón social', 'tercero', 'nombre'] },
  {
    key: 'balance',
    label: 'Saldo a favor',
    type: 'money',
    required: true,
    synonyms: ['saldo a favor', 'saldo', 'saldo actual', 'saldo disponible', 'saldo final', 'saldo a la fecha', 'anticipo', 'anticipos', 'anticipo cliente', 'saldo billetera', 'billetera', 'monedero', 'credito a favor', 'crédito a favor', 'nota credito a favor', 'a favor'],
    examples: ['50.000'],
    description: 'Lo que el cliente tiene a favor en la tienda a la fecha de corte.',
  },
];

export const WALLET_ACCOUNT_LABEL = 'Anticipos de clientes';
const PARTY: PortfolioTexts['party'] = { the: 'el cliente', one: 'cliente', many: 'clientes', where: 'Clientes' };

export const WALLETS_DECISION_KINDS = ['fiscal_not_ready', 'period', 'relation', 'opening_double_count'] as const satisfies readonly ImportDecisionKind[];

/** The wallet a customer has in the store. */
export interface ExistingWallet {
  customer_id: number;
  balance: Decimal;
  is_active: boolean;
  /** Opening balance another import gave them and that still counts. */
  opened: { amount: Decimal; run_number: number } | null;
}

export interface WalletCredit {
  customer_id: number | null;
  customer_name: string;
  customer_tax_id: string | null;
  amount: Decimal;
}

export interface WalletOutcome {
  action: 'create' | 'skip' | 'error';
  issues: ImportRowIssue[];
  credit: WalletCredit | null;
}

export interface WalletsPlan {
  rows: Map<number, WalletOutcome>;
  cards: ImportTargetCard[];
  pending: ImportTargetCard | null;
  /** Kinds of every card without a valid answer; `pending` is the first one. */
  unanswered: ImportTargetCard['kind'][];
  table_errors: string[];
  /** What the rows that load add up to; with `table_errors`, what they would: the card about the advances still compares it. */
  total: Decimal;
  /** What they add to each customer, for the sheets that load after this one. */
  added: Map<string, Decimal>;
  /** What its rows say of each customer it knows, also when the table cannot load yet: {@link WalletsPlanInput.in_file}. */
  brings: Map<string, Decimal>;
}

/** What of accounting is switched off in the store, for {@link flowOffMessage}. */
export interface WalletFlowsOff {
  /** The whole automatic accounting: its area or the plan of the store. */
  automatic: boolean;
  /** «Pagos»: a sale paid with the wallet takes the advance down. */
  payments: boolean;
  /** «Wallet»: top-ups and adjustments of the wallet. */
  wallet: boolean;
}

/** What will not be booked with what the store has switched off (PERLA-O6 e.9); `null` = everything is. */
export function flowOffMessage({ automatic, payments, wallet }: WalletFlowsOff): string | null {
  const open = 'no se hará el asiento y el anticipo quedará abierto en contabilidad';
  const fix = 'en Contabilidad → Flujos o pídele a tu contador que lo ajuste';
  if (automatic) return `Tu tienda no tiene contabilidad automática: los saldos entran, pero cuando un cliente use el suyo ${open}. Actívala o pídele a tu contador que lo ajuste`;
  if (payments) {
    return `Tu tienda tiene apagado el flujo contable «Pagos»: los saldos entran, pero cuando un cliente pague con el suyo ${open}.${wallet ? ' También está apagado «Wallet»: las recargas y los ajustes de la billetera tampoco se contabilizan.' : ''} Actívalo ${fix}`;
  }
  return wallet
    ? `Tu tienda tiene apagado el flujo contable «Wallet»: los saldos entran y las ventas que se paguen con ellos sí se contabilizan, pero las recargas y los ajustes de la billetera no. Actívalo ${fix}`
    : null;
}

export interface WalletsPlanInput {
  rows: readonly ImportStagingRow[];
  parties: readonly PortfolioParty[];
  wallets: readonly ExistingWallet[];
  /** Preview only: what the sheets of this import that load before add to each customer ({@link WalletsPlan.added}). */
  ahead?: ReadonlyMap<string, Decimal>;
  decisions: Partial<Record<string, string>>;
  cutoff: OpeningCutoff;
  accounting_excluded: boolean;
  /** `false`: the books already bring these balances (`opening_includes_advances`). */
  posts: boolean;
  not_ready: readonly { code: string; message: string }[];
  /** The plan of accounts does not exist yet: its keys cannot be judged. */
  without_chart?: boolean;
  broken_accounts: readonly { label: string; configured_code: string | null }[];
  /** Load only: rows the preview left out. */
  kept_out?: ReadonlySet<number>;
  /** Load only: rows of the advances of a booking that did not enter the agenda (u6-38). */
  without_booking?: ReadonlySet<number>;
  /**
   * Only the table of the advances of the bookings: what the sheets of balances
   * the person brought say of each customer ({@link WalletsPlan.brings}).
   * The advance may already be in that balance.
   */
  in_file?: ReadonlyMap<string, Decimal>;
  /**
   * Only that table: the customer the booking of each row found, unless the
   * person corrected who it is; `null` = they are not in the store any more.
   */
  booked?: ReadonlyMap<number, PortfolioParty | null>;
  /** Load only: the customers the card listed when the person answered it. */
  answered_repeats?: AnsweredRepeats;
}

const text = (value: unknown): string | null => {
  const out = value === null || value === undefined ? '' : String(value).trim();
  return out === '' ? null : out;
};
const issue = (field: string | undefined, code: string, message: string, severity: 'error' | 'warning' = 'error'): ImportRowIssue => ({
  ...(field ? { field } : {}),
  code,
  message,
  severity,
});
/** Without the «-» the writer of customers keeps as the last name of who has none. */
const storedName = (party: PortfolioParty): string => (party.names.find((n) => n.trim()) ?? '').replace(/\s+-$/, '').trim();
const leftOut = (issues: ImportRowIssue[]): WalletOutcome => ({ action: 'skip', issues, credit: null });
const list = (names: readonly string[], max = 5): string => `${names.slice(0, max).join(', ')}${names.length > max ? ` y ${names.length - max} más` : ''}`;
const MAX_LISTED = 500;

/** What the cell says, or why it does not load. `null` = zero: there is nothing to load. */
function amountOf(raw: unknown, issues: ImportRowIssue[]): Decimal | null {
  const written = text(raw);
  if (written === null) {
    issues.push(issue('balance', 'required', 'Falta el saldo a favor.'));
    return ZERO;
  }
  const value = typeof raw === 'number' ? raw : parseNumberCell(written);
  if (value === null || !Number.isFinite(value)) {
    issues.push(issue('balance', 'invalid_amount', `«${written}» no es un valor en Saldo a favor.`));
    return ZERO;
  }
  const exact = D(String(value));
  const amount = exact.toDecimalPlaces(2);
  if (exact.isNegative() && !exact.isZero()) {
    issues.push(issue('balance', 'balance_negative', 'El saldo es negativo: ese cliente te debe. Cárgalo como cuenta por cobrar en «Cartera de clientes inicial»; no se resta de otros saldos.'));
    return ZERO;
  }
  if (amount.isZero()) return null;
  if (amount.gt(ENTRY_TOTAL_MAX)) issues.push(issue('balance', 'amount_too_large', 'El saldo supera el máximo permitido (9.999.999.999,99).'));
  else if (!exact.eq(amount)) issues.push(issue('balance', 'amounts_rounded', `El saldo se redondea a dos decimales: se carga $${formatAmount(amount)}.`, 'warning'));
  return amount;
}

export function planWallets(input: WalletsPlanInput): WalletsPlan {
  const { decisions, cutoff } = input;
  const cards: ImportTargetCard[] = [];
  const table_errors: string[] = [];
  const rows = new Map<number, WalletOutcome>();
  /** The answer covers customers the person did not see when they gave it. */
  let unseen: ImportTargetCard | null = null;
  let added = new Map<string, Decimal>();
  let brings = new Map<string, Decimal>();
  const finish = (): WalletsPlan => {
    const total = [...rows.values()].reduce((sum, r) => (r.action === 'create' && r.credit ? sum.plus(r.credit.amount) : sum), ZERO);
    if (table_errors.length > 0) {
      // Every row that was going to load, not only the first one: the table is
      // not in IMPORT_ALL_OR_NOTHING_TARGETS, so what is left clean could load.
      const live = [...rows.values()].filter((r) => r.action !== 'skip');
      const loading = live.filter((r) => r.action === 'create');
      for (const row of loading.length > 0 ? loading : live.slice(0, 1)) {
        row.issues.push(...table_errors.map((m) => issue(undefined, 'opening_table', m)));
        row.action = 'error';
      }
      added = new Map();
    }
    const open = cards.filter((c) => c === unseen || !c.options.some((o) => o.value === decisions[c.kind]));
    return {
      rows,
      cards,
      pending: open[0] ?? null,
      unanswered: open.map((c) => c.kind),
      table_errors,
      total,
      added,
      brings,
    };
  };
  if (input.accounting_excluded) {
    for (const row of input.rows) rows.set(row.id, leftOut([issue(undefined, 'excluded_by_decision', 'No se carga: elegiste no cargar las tablas contables de esta importación.', 'warning')]));
    return finish();
  }

  // Without entries neither the period nor its date are used.
  if (input.posts) {
    if (input.not_ready.length > 0) {
      const missing = input.not_ready.map((m) => m.message);
      cards.push({ kind: 'fiscal_not_ready', impact: 'high', message: `Antes de cargar contabilidad: ${missing.join(' ')}`, options: [], details: { missing } });
    }
    if (cutoff.error) table_errors.push(cutoff.error);
    if (cutoff.card) cards.push(cutoff.card);
  }
  // The keys always count: the balance goes down with them when it is used (PERLA-O6 a).
  if (!input.without_chart) table_errors.push(...input.broken_accounts.map((a) => mappingError(a.label, a.configured_code)));

  const { byDigits, byName } = partyIndex(input.parties);
  const missing = new Map<string, { label: string; rows: number[] }>();
  const partyKeys = new Map<number, string>();
  for (const row of input.rows) {
    if (input.kept_out?.has(row.id)) {
      rows.set(row.id, leftOut([issue(undefined, 'excluded_by_decision', 'No se carga: quedó por fuera al revisar la importación.', 'warning')]));
      continue;
    }
    if (input.without_booking?.has(row.id)) {
      rows.set(row.id, leftOut([issue(undefined, 'booking_not_loaded', 'No se carga: su cita no entró en la agenda.', 'warning')]));
      continue;
    }
    const data = row.data ?? {};
    const issues: ImportRowIssue[] = [];
    const amount = amountOf(data.balance, issues);
    if (amount === null) {
      rows.set(row.id, leftOut([issue('balance', 'zero_balance', 'Saldo en cero: no se carga.', 'warning')]));
      continue;
    }
    const tax_id = text(data.party_tax_id);
    const name = text(data.party_name);
    if (partyTaxIdTooLong(tax_id)) issues.push(issue('party_tax_id', 'invalid_document', `${PARTY_TAX_ID_TOO_LONG[0].toUpperCase()}${PARTY_TAX_ID_TOO_LONG.slice(1)}: corrígelo o deja la celda vacía.`));
    const known_party = input.booked?.get(row.id);
    const found = known_party === undefined ? matchParty(tax_id, name, byDigits, byName) : known_party ? [known_party] : [];
    if (!tax_id && !name) issues.push(issue('party_tax_id', 'required', 'Falta el cliente: escribe su documento o su nombre.'));
    else if (found.length > 1) {
      issues.push(issue('party_name', 'party_ambiguous', tax_id
        ? `Hay ${found.length} clientes con ese dato: revisa en Clientes cuál es y corrige el documento del otro.`
        : `Hay ${found.length} clientes con ese dato: escribe el documento.${input.booked ? ' Si no tiene, agrégaselo en Clientes.' : ''}`));
    } else if (found.length === 0 && !issues.some((i) => i.severity === 'error')) {
      const key = partyTaxId(tax_id).digits || partyNameKey(name ?? '');
      const known = missing.get(key) ?? { label: name ?? (tax_id as string), rows: [] };
      known.rows.push(row.id);
      missing.set(key, known);
    }
    const party = found.length === 1 ? found[0] : undefined;
    if (party) partyKeys.set(row.id, party.id === null ? partyTaxId(party.tax_id).digits || partyNameKey(party.names[0] ?? '') : `#${party.id}`);
    rows.set(row.id, {
      action: issues.some((i) => i.severity === 'error') ? 'error' : 'create',
      issues,
      credit: amount.isZero() ? null : {
        customer_id: party?.id ?? null,
        // The cell of an advance may say how to reach who booked: the entry takes the name of the customer.
        customer_name: (input.booked && party && storedName(party)) || (name ?? party?.names.find((n) => n.trim()) ?? ''),
        customer_tax_id: party?.tax_id ?? tax_id,
        amount,
      },
    });
  }

  if (missing.size > 0) cards.push(missingPartiesCard(missing, rows, decisions.relation, PARTY, 'saldos', leftOut));

  brings = broughtBy(rows, partyKeys);
  openedBefore(input, rows, cards, partyKeys, (card) => { unseen = card; });
  added = runningBalances(input, rows, partyKeys);
  return finish();
}

function broughtBy(rows: ReadonlyMap<number, WalletOutcome>, partyKeys: ReadonlyMap<number, string>): Map<string, Decimal> {
  const out = new Map<string, Decimal>();
  for (const [id, { action, credit }] of rows) {
    const key = partyKeys.get(id);
    if (key !== undefined && credit && action !== 'skip') out.set(key, (out.get(key) ?? ZERO).plus(credit.amount));
  }
  return out;
}

/**
 * Customers another import already gave an opening balance, or that the sheet
 * of balances of this same file also brings when the row is the advance of a
 * booking (u6-38): it may be the same money twice, so only a typed answer adds
 * it again (PERLA-O6 e.5).
 */
function openedBefore(input: WalletsPlanInput, rows: Map<number, WalletOutcome>, cards: ImportTargetCard[], partyKeys: ReadonlyMap<number, string>, mark: (card: ImportTargetCard) => void): void {
  const wallets = new Map(input.wallets.map((w) => [w.customer_id, w]));
  const refOf = new Map(input.rows.map((row) => [row.id, row.row_ref]));
  const again = [...rows].flatMap(([id, outcome]) => {
    if (outcome.action !== 'create' || !outcome.credit) return [];
    const opened = outcome.credit.customer_id === null ? null : wallets.get(outcome.credit.customer_id)?.opened ?? null;
    const sheet = input.in_file?.get(partyKeys.get(id) ?? '') ?? null;
    return opened || sheet ? [{ id, opened, sheet, credit: outcome.credit }] : [];
  });
  if (again.length === 0) return;
  // Without the customer for the ones of this file: one it creates has no number until it loads.
  const keys = [...new Set(again.flatMap(({ id, credit, opened, sheet }) => [
    ...(opened ? [markOf([refOf.get(id) ?? '', credit.customer_id as number, credit.amount.toFixed(2), opened.amount.toFixed(2)])] : []),
    ...(sheet ? [markOf([refOf.get(id) ?? '', 'file', credit.amount.toFixed(2), sheet.toFixed(2)])] : []),
  ]))].sort();
  const one = again.length === 1;
  const stored = again.filter((a) => a.opened);
  const twice = again.filter((a) => a.sheet);
  const says = [
    ...(stored.length === 0 ? [] : [`${stored.length === 1 ? '1 cliente ya tiene' : `${stored.length} saldos son de clientes que ya tienen`} un saldo a favor de apertura: ${list([...new Set(stored.map(({ credit, opened }) => `${credit.customer_name}, $${formatAmount(opened!.amount)} de la importación #${opened!.run_number}`))], 3)}. Puede ser el mismo archivo otra vez: cargarlo${stored.length === 1 ? '' : 's'} suma los dos`]),
    ...(twice.length === 0 ? [] : [`${twice.length === 1 ? 'El anticipo de 1 cita es de un cliente que también viene' : `Los anticipos de ${twice.length} citas son de clientes que también vienen`} en tu hoja de Saldos a favor: ${list([...new Set(twice.map(({ credit, sheet }) => `${credit.customer_name}, $${formatAmount(credit.amount)} de su cita y $${formatAmount(sheet!)} en la hoja`))], 3)}. Puede ser el mismo dinero: cargarlo${twice.length === 1 ? '' : 's'} suma los dos`]),
  ];
  const card: ImportTargetCard = {
    kind: 'opening_double_count',
    impact: 'high',
    message: says.join('. '),
    options: [
      { value: OPENING_VALUES.exclude, label: one ? 'No cargar ese saldo' : 'No cargar esos saldos', description: stored.length > 0 ? 'Lo que ya tienen queda como está; el resto de la tabla se carga.' : 'Queda solo lo que trae tu hoja de Saldos a favor; el resto de la tabla se carga.' },
      { value: OPENING_VALUES.load_anyway, label: stored.length > 0 ? 'Sumarlo al que tienen' : 'Sumarlo al de la hoja', description: `Entiendo que ${one ? 'ese cliente queda' : 'esos clientes quedan'} con los dos saldos a favor.` },
    ],
    details: { accounts: keys.slice(0, MAX_LISTED), count: keys.length, wallets: again.length },
    subject: markOf(keys),
  };
  cards.push(card);
  const seen = input.answered_repeats;
  const changed = !!seen && seen.mark !== card.subject && (keys.some((k) => !seen.keys.includes(k)) || seen.count > seen.keys.length);
  if (changed) mark(card);
  if (changed || input.decisions.opening_double_count !== OPENING_VALUES.exclude) return;
  for (const { id, credit, opened, sheet } of again) {
    const why = opened ? `ya tiene $${formatAmount(opened.amount)} de la importación #${opened.run_number}` : `ya trae $${formatAmount(sheet!)} en tu hoja de Saldos a favor`;
    rows.set(id, leftOut([issue(undefined, 'excluded_by_decision', `No se carga: «${credit.customer_name}» ${why} y elegiste no sumarlo.`, 'warning')]));
  }
}

/** «Tenía $20.000, queda en $70.000», row by row; a wallet that is off or would overflow stops its row. */
function runningBalances(input: WalletsPlanInput, rows: ReadonlyMap<number, WalletOutcome>, partyKeys: ReadonlyMap<number, string>): Map<string, Decimal> {
  const wallets = new Map(input.wallets.map((w) => [`#${w.customer_id}`, w]));
  const running = new Map<string, { balance: Decimal; rows: number }>();
  const added = new Map<string, Decimal>();
  for (const [id, outcome] of rows) {
    const key = partyKeys.get(id);
    if (outcome.action !== 'create' || !outcome.credit || key === undefined) continue;
    const { amount, customer_name } = outcome.credit;
    const wallet = wallets.get(key);
    if (wallet && !wallet.is_active) {
      outcome.action = 'error';
      outcome.issues.push(issue('party_name', 'wallet_inactive', `La billetera de «${customer_name}» está desactivada: actívala antes de cargar su saldo.`));
      continue;
    }
    const known = running.get(key) ?? { balance: (wallet?.balance ?? ZERO).plus(input.ahead?.get(key) ?? 0), rows: 0 };
    const after = known.balance.plus(amount);
    if (after.gt(ENTRY_TOTAL_MAX)) {
      outcome.action = 'error';
      outcome.issues.push(issue('balance', 'amount_too_large', `Con este saldo «${customer_name}» supera el máximo permitido (9.999.999.999,99).`));
      continue;
    }
    running.set(key, { balance: after, rows: known.rows + 1 });
    added.set(key, (added.get(key) ?? ZERO).plus(amount));
    if (known.balance.isZero()) continue;
    outcome.issues.push(issue('balance', 'balance_before_after',
      `${known.rows > 0 ? `«${customer_name}» viene en varias filas: sus saldos se suman. ` : input.ahead?.has(key) ? `«${customer_name}» también viene en otra hoja de esta importación: sus saldos se suman. ` : ''}Saldo antes: $${formatAmount(known.balance)}. Después: $${formatAmount(after)}.`, 'warning'));
  }
  return added;
}
