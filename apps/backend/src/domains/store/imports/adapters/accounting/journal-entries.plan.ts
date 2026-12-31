import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../../common/services/data/default-account-mappings.data';
import { ENTRY_TOTAL_MAX } from '../../../accounting/journal-entries/journal-entries.service';
import {
  readAutoEntriesChoice,
  repeatedAgainValue,
  stockMark,
  writeAutoEntriesChoice,
  type AutoEntriesChoice,
} from '../../accounting/auto-entries-choice';
import { shareStockLines, type StockDebt, type StockLine } from '../../accounting/stock-debts';
import { PORTFOLIO_OVERLAP_KIND, otherAccountsText, portfolioOwnName, portfolioLoadValue, type LivePortfolio } from '../../accounting/portfolio-overlap';
import { sharedBooksNotice, sharedBooksText } from '../../accounting/shared-books';
import type {
  FieldSpec,
  ImportDecisionKind,
  ImportDecisionOption,
  ImportRowIssue,
  ImportStagingRow,
  ImportTableNotice,
} from '../../contracts/imports-contract';
import { parseDateCell, parseNumberCell } from '../../normalize/value-parsers';
import type { ImportExclusionCode } from '../../outcomes/import-row-outcomes.types';
import { IMPORT_TARGET_NOTICES, type ImportTargetCard } from '../../staging/staging.types';
import { PARTY_TAX_ID_TOO_LONG, partyTaxId, partyTaxIdTooLong, type AccountingCalendar } from './accounting-table-reader';
import { normalizeChartCode } from './chart-of-accounts.import-target';
import { formatAmount, formatDay, isIsoDay, monthPeriodOf, type OpeningAccount } from './opening-balances.plan';

/**
 * Rules of the historical entries (odd/tasks/importador-universal.md §6.5,
 * §6.5.1; u3-11), without a database: the preview and the load decide with the
 * same function. The adapter (`journal-entries.import-target.ts`) reads what
 * it needs and writes.
 *
 * An entry loads whole or is left out whole, with one reason on each of its
 * rows (D21): no line is ever taken out and no balancing line is ever added.
 * The accounts are the ones of the file, checked against the plan of the
 * store; the groups the notices talk about come from the default code of the
 * mapping keys, never from a code written here (CONTRATO-CONTABLE).
 */

type Decimal = Prisma.Decimal;
const D = (value: Prisma.Decimal.Value): Decimal => new Prisma.Decimal(value);
const ZERO = D(0);

/** Lines of one entry (§6.5 «Cuadre y tamaño»). */
export const JOURNAL_MAX_LINES = 5_000;

// ─── Fields ─────────────────────────────────────────────────────────────────

export const JOURNAL_ENTRIES_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'voucher_type',
    label: 'Tipo de comprobante',
    type: 'text',
    required: false,
    synonyms: ['tipo comprobante', 'tipo de comprobante', 'tipo documento contable', 'fuente', 'clase comprobante'],
    examples: ['CE'],
    max_length: 20,
  },
  {
    key: 'voucher',
    label: 'Comprobante',
    type: 'text',
    required: false,
    synonyms: ['comprobante', 'numero comprobante', 'número comprobante', 'numero de comprobante', 'número de comprobante', 'no comprobante', 'consecutivo', 'asiento', 'numero asiento', 'número asiento', 'voucher'],
    examples: ['CE-000123'],
    max_length: 60,
  },
  {
    key: 'entry_date',
    label: 'Fecha',
    type: 'date',
    required: true,
    synonyms: ['fecha', 'fecha comprobante', 'fecha contable', 'fecha asiento', 'fecha elaboracion', 'fecha elaboración', 'date'],
    examples: ['15/10/2026'],
  },
  {
    key: 'account_code',
    label: 'Cuenta',
    type: 'text',
    required: true,
    synonyms: ['cuenta', 'codigo cuenta', 'código cuenta', 'codigo contable', 'código contable', 'cuenta contable', 'puc', 'account'],
    examples: ['143505'],
    max_length: 40,
  },
  {
    key: 'debit',
    label: 'Débito',
    type: 'money',
    required: false,
    synonyms: ['debito', 'débito', 'debitos', 'débitos', 'debe', 'valor debito', 'valor débito', 'debit'],
    examples: ['300.000'],
  },
  {
    key: 'credit',
    label: 'Crédito',
    type: 'money',
    required: false,
    synonyms: ['credito', 'crédito', 'creditos', 'créditos', 'haber', 'valor credito', 'valor crédito', 'credit'],
    examples: ['300.000'],
  },
  {
    key: 'description',
    label: 'Detalle',
    type: 'text',
    required: false,
    synonyms: ['detalle', 'descripcion', 'descripción', 'concepto', 'observaciones', 'glosa'],
    examples: ['Compra de mercancía'],
    max_length: 500,
  },
  {
    key: 'document',
    label: 'Documento',
    type: 'text',
    required: false,
    synonyms: ['documento', 'documento cruce', 'documento soporte', 'factura', 'referencia'],
    examples: ['FC-9921'],
    max_length: 60,
  },
  {
    key: 'third_party_tax_id',
    label: 'NIT del tercero',
    type: 'document',
    required: false,
    synonyms: ['nit', 'nit tercero', 'identificacion', 'identificación', 'identificacion tercero', 'documento tercero'],
    examples: ['900123456-7'],
    max_length: 50,
  },
  {
    key: 'third_party_name',
    label: 'Tercero',
    type: 'text',
    required: false,
    synonyms: ['tercero', 'nombre tercero', 'nombre del tercero', 'razon social', 'razón social'],
    examples: ['Distribuidora Andina S.A.S.'],
    max_length: 255,
  },
];

// ─── Answers ────────────────────────────────────────────────────────────────

export const JOURNAL_DECISION_KINDS = [
  'fiscal_not_ready',
  'journal_grouping',
  'period',
  'opening_overlap',
  'auto_entries_overlap',
  'journal_repeated',
  'stock_difference',
  PORTFOLIO_OVERLAP_KIND,
] as const satisfies readonly ImportDecisionKind[];
export type JournalDecisionKind = (typeof JOURNAL_DECISION_KINDS)[number];

export interface JournalCard extends ImportTargetCard {
  kind: JournalDecisionKind;
  impact: 'high';
}

export const JOURNAL_VALUES = {
  exclude: 'exclude',
  group: 'group',
  create: 'create',
  load_anyway: 'load_anyway',
} as const;

/**
 * «Aceptar la diferencia»: the amount goes in the answer, so another one asks
 * again. With several inventory accounts, each one with its own.
 */
export const stockDifferenceValue = (difference: Decimal | readonly { prefix: string; left: Decimal }[]): string =>
  `accept:${Array.isArray(difference) ? difference.map((d: { prefix: string; left: Decimal }) => `${d.prefix}=${d.left.toFixed(2)}`).join(';') : (difference as Decimal).toFixed(2)}`;
const ACCEPTED_DIFFERENCE = /^accept:(-?\d+\.\d{2}|\d+=-?\d+\.\d{2}(?:;\d+=-?\d+\.\d{2})*)$/;
export const isAcceptedStockDifference = (value: string | null | undefined): value is string => ACCEPTED_DIFFERENCE.test(value ?? '');
/** What was accepted for the account of `prefix`; `null` = nothing. */
export function acceptedStockDifference(value: string | null | undefined, prefix?: string): Decimal | null {
  const [, said] = ACCEPTED_DIFFERENCE.exec(value ?? '') ?? [];
  if (said === undefined) return null;
  if (!said.includes('=')) return D(said);
  const own = said.split(';').find((part) => part.startsWith(`${prefix}=`));
  return own ? D(own.slice(own.indexOf('=') + 1)) : null;
}

// ─── Input ──────────────────────────────────────────────────────────────────

/** What the import owes to one inventory account it took its initial stock out of. */
export interface StockGapInput extends StockDebt {
  run_number: number;
}

/** The lines of some entries, as {@link shareStockLines} reads them. */
export const stockLinesOf = (entries: readonly { lines: readonly { account_code: string; debit: Decimal; credit: Decimal }[] }[]): StockLine[] =>
  entries.flatMap((e) => e.lines).map((l) => ({ account_code: l.account_code, net: l.debit.minus(l.credit) }));

export interface DatedAmount {
  /** AAAA-MM-DD. */
  date: string;
  net: Decimal;
}

/** Live initial loads that are chosen together: one import, or one day, of a store (§6.5.1 point 1.1). */
export interface InitialStockGroup {
  key: string;
  label: string;
  store_name: string;
  from: string;
  to: string;
  count: number;
  /** Value of the loads by day; empty while this import has not loaded them. */
  amounts: readonly DatedAmount[];
  /** This same import brings them: their value is known when it loads. */
  coming?: boolean;
  /** Loaded by this same import: the preview could not give their value. */
  own?: boolean;
  /** Of another store of the entity, or of its central warehouse (§6.6). */
  foreign?: boolean;
  /** Loads that cannot be reverted with the date and the period they have (§6.5.1 point 1.2). */
  blocks: readonly { entry_number: string; message: string }[];
}

export interface InitialStockInput {
  /** Code that starts every inventory account. */
  prefix: string;
  groups: readonly InitialStockGroup[];
  /** What the books had in inventory before this import, by day, initial loads included. */
  books: readonly DatedAmount[];
  /** What the other sheets of entries of this import leave in inventory, loaded or about to load. */
  siblings?: readonly DatedAmount[];
  /** Last entry of those sheets. */
  siblings_last?: string | null;
  /** Of that, what the opening balances brought: it is part of what the history says. */
  opening: readonly DatedAmount[];
}

/** Live initial loads whose entry does not touch the inventory account (PERLA-U311 Q3). */
export interface StockElsewhere {
  count: number;
  accounts: readonly { code: string; name: string; amount: Decimal }[];
}

/** A live entry that another import loaded (PERLA-U311 N4). */
export interface ImportedEntry {
  entry_number: string;
  run_number: number;
}

export interface JournalPlanInput {
  /** Every row of the table that is not excluded. */
  rows: readonly ImportStagingRow[];
  /** Preview only: rows the person left out. An entry that still balances without them is told. */
  excluded_rows?: readonly ImportStagingRow[];
  accounts: ReadonlyMap<string, OpeningAccount>;
  decisions: Partial<Record<string, string>>;
  calendar: AccountingCalendar;
  /** Whether this person may create periods / void entries in these books (§5.5: the shared ones ask for the pair of the organization). */
  may_create: boolean;
  may_void: boolean;
  /** Stores that share these books; `null` = only this one. */
  shared_stores: number | null;
  /** `puc_seed` = «No cargar las tablas contables». */
  accounting_excluded: boolean;
  /** What accounting still lacks, apart from what this import brings. */
  not_ready: readonly { code: string; message: string }[];
  /** Latest cut-off date of the live opening balances, and the one of this import. */
  opening_cutoff: string | null;
  /** Posted automatic entries by period, without the initial stock ones. */
  autos: readonly { period_id: number; name: string; count: number }[];
  stock: InitialStockInput | null;
  /** Code that starts every inventory account, when there are live initial loads: other inventory accounts of the file are told (N3). */
  counted_prefix?: string | null;
  elsewhere?: StockElsewhere | null;
  /** By {@link JournalCandidate.id}: entries of the file that another import already loaded and still count. */
  repeated?: ReadonlyMap<string, ImportedEntry>;
  /** Opening portfolio already in the books with its own entries (PERLA-CARTERA Q4). */
  portfolio?: readonly LivePortfolio[];
  /** What the import took out and nothing it loaded replaces yet, in the last sheet that can bring it (Q2). */
  gaps?: readonly StockGapInput[];
  /** Lines of the import already in the books, and the ones its other sheets still bring. */
  gap_lines?: readonly StockLine[];
  /** Groups the person asked to compare, although the card does not propose them. */
  picked?: readonly string[];
  /** Load only: rows the preview left out. They stay out although the reason is gone. */
  kept_out?: ReadonlySet<number>;
  /** Load only: what the cards said when the person answered them. */
  answered?: { cutoff_date: string | null; new_periods: readonly string[]; periods: readonly number[]; groups: readonly string[]; difference_account?: string | null };
}

// ─── Plan ───────────────────────────────────────────────────────────────────

export interface JournalLine {
  row_id: number;
  account_code: string;
  account_id: number | null;
  description: string | null;
  debit: Decimal;
  credit: Decimal;
  third_party_tax_id: string | null;
  third_party_name: string | null;
}

export interface JournalEntryPlan {
  key: string;
  /** Number in the file, or how the entry is told apart without one. */
  reference: string;
  date: string;
  /** Open period that covers it; `null` = the pre-step creates it. */
  period_id: number | null;
  description: string;
  lines: JournalLine[];
  row_ids: number[];
  debits: Decimal;
  credits: Decimal;
  /** Net it leaves in the inventory accounts. */
  inventory: Decimal;
  moves_inventory: boolean;
}

export interface JournalRowOutcome {
  action: 'create' | 'skip';
  issues: ImportRowIssue[];
  account_code: string | null;
}

export interface JournalPlan {
  rows: Map<number, JournalRowOutcome>;
  /** Entries that load, in the order of the file. */
  entries: JournalEntryPlan[];
  excluded: { reference: string; code: ImportExclusionCode; message: string }[];
  cards: JournalCard[];
  /** The card without a valid answer, if any. */
  pending: JournalCard | null;
  /** Periods the pre-step creates. */
  create_periods: ReturnType<typeof monthPeriodOf>[];
  /** Groups of initial loads the person chose to revert. */
  revert_groups: string[];
  notices: ImportTableNotice[];
}

const text = (value: unknown): string | null => {
  const out = value === null || value === undefined ? '' : String(value).trim();
  return out === '' ? null : out;
};
const thousands = (n: number): string => formatAmount(n);
const plural = (n: number, one: string, many: string): string => `${thousands(n)} ${n === 1 ? one : many}`;
const list = (items: readonly string[], max = 5): string =>
  `${items.slice(0, max).join(', ')}${items.length > max ? ` y ${thousands(items.length - max)} más` : ''}`;
const issue = (code: string, message: string): ImportRowIssue => ({ code, message, severity: 'warning' });

const TOTAL_LABEL = /^(sumas?|sub ?total(es)?|total(es)?|gran total)\b/i;

/** Two digits of the group a mapping key posts to by default. */
const groupOf = (key: string): string => DEFAULT_ACCOUNT_MAPPINGS[key].code.slice(0, 2);
const SUBMODULES = [
  groupOf('inventory.adjusted.inventory'),
  groupOf('payment.received.accounts_receivable'),
  groupOf('ap.payment.accounts_payable'),
];

interface Problem {
  code: ImportExclusionCode;
  message: string;
}

interface Parsed {
  row: ImportStagingRow;
  /** Voucher as the file writes it. */
  voucher: string | null;
  key: string;
  date: string | null;
  code: string | null;
  debit: Decimal;
  credit: Decimal;
  description: string | null;
  document: string | null;
  tax_id: string | null;
  party: string | null;
  total: boolean;
  problem: Problem | null;
}

/** AAAA-MM-DD of a cell the staging already read, or that a person wrote. */
function dayOf(raw: unknown): string | null {
  const value = text(raw);
  if (value === null) return null;
  const day = isIsoDay(value) ? value : parseDateCell(value, 'dmy', false);
  return isIsoDay(day) ? day : null;
}

/** «CE-12», «CE 12» and «CE12» already say their type; «10» does not say type 1. */
function carriesType(number: string, type: string): boolean {
  if (!number.toLowerCase().startsWith(type.toLowerCase())) return false;
  const rest = number.slice(type.length);
  return /^[\s\-_./#:]/.test(rest) || (/\p{L}$/u.test(type) && /^\d/.test(rest));
}

function parseRow(row: ImportStagingRow): Parsed {
  const data = row.data ?? {};
  let problem: Problem | null = null;
  const fail = (code: ImportExclusionCode, message: string): void => {
    problem ??= { code, message };
  };
  const amount = (field: 'debit' | 'credit', label: string): Decimal => {
    const raw = data[field];
    if (text(raw) === null) return ZERO;
    const value = typeof raw === 'number' ? raw : parseNumberCell(String(raw));
    if (value === null || !Number.isFinite(value)) {
      fail('invalid_amount', `«${text(raw)}» no es un valor en ${label}`);
      return ZERO;
    }
    const read = D(String(value)).toDecimalPlaces(2);
    if (read.isNegative() && !read.isZero()) fail('invalid_amount', `${label} trae un valor negativo (${formatAmount(read)}): escríbelo en positivo en el otro lado`);
    return read;
  };
  const type = text(data.voucher_type);
  const number = text(data.voucher);
  const voucher = number === null ? null : type && !carriesType(number, type) ? `${type}-${number}` : number;
  const raw_code = text(data.account_code);
  const code = normalizeChartCode(data.account_code);
  const total = code === null && [raw_code, number, text(data.description)].some((label) => label !== null && TOTAL_LABEL.test(label));
  const debit = amount('debit', 'Débito');
  const credit = amount('credit', 'Crédito');
  if (code === null) fail('account_missing', raw_code ? `«${raw_code}» no es una cuenta` : 'una línea no trae cuenta');
  if (!debit.isZero() && !credit.isZero()) fail('invalid_amount', `la cuenta ${code ?? ''} trae débito y crédito en la misma línea`);
  const date = dayOf(data.entry_date);
  if (date === null && text(data.entry_date) !== null) fail('invalid_date', `«${text(data.entry_date)}» no es una fecha`);
  const document = text(data.document);
  const tax_id = text(data.third_party_tax_id);
  const party = text(data.third_party_name);
  // Without a number the third party tells the entry: his NIT is the same one however each line writes it.
  const who = partyTaxId(tax_id).digits || tax_id || party || '';
  if (partyTaxIdTooLong(tax_id)) fail('third_party_too_long', `${PARTY_TAX_ID_TOO_LONG}: corrígelo o deja la celda vacía`);
  return {
    row,
    voucher,
    key: voucher !== null ? `v:${voucher.toLowerCase()}`.slice(0, 120) : `s:${[date ?? '', document ?? '', who].join('|').toLowerCase()}`.slice(0, 120),
    date,
    code,
    debit,
    credit,
    description: text(data.description),
    document,
    tax_id,
    party,
    total,
    problem,
  };
}

/** Group every row of the table loads with: the same one in every page. */
export const journalGroupKey = (row: ImportStagingRow): string => parseRow(row).key;

/** What sharing a file of entries out by periods reads of a line (u6-12): the same as the plan. */
export const journalLineOf = (row: Pick<ImportStagingRow, 'data'>): Pick<Parsed, 'key' | 'date' | 'debit' | 'credit' | 'total'> => parseRow(row as ImportStagingRow);

interface Draft extends Omit<JournalEntryPlan, 'period_id'> {
  period_id: number | null;
  /** Voucher of the file it comes from: several entries may share it. */
  group_key: string;
  voucher: boolean;
  problem: Problem | null;
}

const sum = (rows: readonly Parsed[], side: 'debit' | 'credit'): Decimal => rows.reduce((total, r) => total.plus(r[side]), ZERO);
const balanced = (rows: readonly Parsed[]): boolean => sum(rows, 'debit').eq(sum(rows, 'credit'));

const byPart = (rows: readonly Parsed[], partOf: (date: string) => string): Map<string, Parsed[]> => {
  const out = new Map<string, Parsed[]>();
  for (const p of rows) {
    const key = partOf(p.date ?? '');
    const part = out.get(key);
    if (part) part.push(p);
    else out.set(key, [p]);
  }
  return out;
};
const yearOf = (date: string): string => date.slice(0, 4);

/** «2025 y 2026». */
const both = (items: readonly string[]): string => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} y ${items[items.length - 1]}`);

/** Why a line without a date leaves its number out, naming the years it takes with it. */
function undated(dates: readonly string[]): string {
  if (dates.length < 2) return 'una línea no trae fecha';
  const years = [...new Set(dates.map(yearOf))].sort();
  return years.length > 1
    ? `una línea no trae fecha y ese número viene en ${both(years)}: no se sabe de cuál es, así que no se carga en ninguno. Escribe la fecha de esa línea`
    : 'una línea no trae fecha y ese número viene con varias: no se sabe de cuál es';
}

/**
 * One entry per voucher; a voucher with several dates is one per date when
 * each date balances by itself. The numbers start again every year: one that
 * does not balance never takes with it the one of another year that does.
 */
function draftsOf(rows: readonly Parsed[], input: JournalPlanInput): Draft[] {
  const groups = new Map<string, Parsed[]>();
  for (const p of rows) {
    const group = groups.get(p.key);
    if (group) group.push(p);
    else groups.set(p.key, [p]);
  }
  const out: Draft[] = [];
  for (const [key, group] of groups) {
    const dates = [...new Set(group.flatMap((p) => (p.date ? [p.date] : [])))];
    // A line without its own date is of the only one its voucher has.
    if (dates.length === 1) for (const p of group) p.date ??= dates[0];
    if (group.some((p) => p.date === null)) {
      const draft = draftOf(key, '', group, dates[0] ?? '', input);
      draft.problem = { code: 'invalid_date', message: draft.problem?.code === 'invalid_date' ? draft.problem.message : undated(dates) };
      out.push(draft);
      continue;
    }
    const years = byPart(group, yearOf);
    const eachDate = (rows: readonly Parsed[]): boolean => [...byPart(rows, (date) => date).values()].every(balanced);
    if (years.size > 1 && !eachDate(group) && [...years.values()].some(eachDate)) {
      for (const [year, part] of years) {
        for (const draft of draftsOfGroup(key, part, input, year)) {
          // The other year keeps the same number: the reason says which one it is.
          if (draft.problem) draft.problem = { ...draft.problem, message: `en ${year}, ${draft.problem.message}` };
          out.push(draft);
        }
      }
    } else out.push(...draftsOfGroup(key, group, input, ''));
  }
  return out;
}

/** What tells an entry from another one in the books: number, date and total (N4). */
export interface JournalCandidate {
  id: string;
  /** Voucher as {@link journalVoucherOf} leaves it. */
  voucher: string;
  date: string;
  total: string;
}
/** Voucher of the key an entry is saved with (`import_run_items.group_key`): without its date or year. */
export const VOUCHER_PART = '@[0-9]{4}(-[0-9]{2}-[0-9]{2})?$';
const candidateOf = (d: Pick<Draft, 'group_key' | 'date' | 'debits'>): JournalCandidate => {
  const total = d.debits.toFixed(2);
  return { id: [d.group_key, d.date, total].join('|'), voucher: d.group_key, date: d.date, total };
};
export const journalCandidates = (input: JournalPlanInput): JournalCandidate[] =>
  draftsOf(input.rows.map(parseRow).filter((p) => !p.total), input).filter((d) => !d.problem).map(candidateOf);

/** Entries of dated rows of one voucher. `year`: only the ones of that year. */
function draftsOfGroup(key: string, group: readonly Parsed[], input: JournalPlanInput, year: string): Draft[] {
  const byDate = byPart(group, (date) => date);
  const [first] = byDate.keys();
  if (byDate.size > 1 && [...byDate.values()].every(balanced)) {
    return [...byDate].map(([date, part]) => draftOf(key, date, part, date, input));
  }
  const draft = draftOf(key, year, group, first, input);
  if (byDate.size > 1) draft.problem ??= { code: 'unbalanced', message: `trae ${thousands(byDate.size)} fechas y no cuadra en cada una` };
  return [draft];
}

function draftOf(group_key: string, part: string, group: readonly Parsed[], date: string, input: JournalPlanInput): Draft {
  const [head] = group;
  const reference =
    head.voucher ?? [date ? formatDay(date) : 'sin fecha', head.document, head.party ?? head.tax_id].filter(Boolean).join(' · ');
  const said = group.find((p) => p.description)?.description;
  const without_chart = input.not_ready.some((m) => m.code === 'CHART_OF_ACCOUNTS');
  // A line without amount says nothing in the books; its row says so.
  const written = group.filter((p) => !p.debit.isZero() || !p.credit.isZero());
  const debits = sum(group, 'debit');
  const credits = sum(group, 'credit');
  const prefix = input.stock?.prefix;
  const in_stock = (p: Parsed): boolean => !!prefix && !!p.code?.startsWith(prefix);
  return {
    key: part ? `${group_key}@${part}` : group_key,
    group_key,
    voucher: head.voucher !== null,
    reference,
    date,
    period_id: null,
    description: [`Origen: ${reference}`, said].filter(Boolean).join(' · ').slice(0, 500),
    lines: written.map((p) => ({
      row_id: p.row.id,
      account_code: p.code ?? '',
      account_id: input.accounts.get(p.code ?? '')?.id ?? null,
      description: p.description,
      debit: p.debit,
      credit: p.credit,
      third_party_tax_id: p.tax_id,
      third_party_name: p.party,
    })),
    row_ids: group.map((p) => p.row.id),
    debits,
    credits,
    inventory: written.filter(in_stock).reduce((net, p) => net.plus(p.debit).minus(p.credit), ZERO),
    moves_inventory: written.some(in_stock),
    problem: dataProblem(group, written, debits, credits, without_chart ? null : input.accounts, input.answered !== undefined),
  };
}

/** First reason of its own lines that leaves the entry out. */
function dataProblem(
  group: readonly Parsed[],
  written: readonly Parsed[],
  debits: Decimal,
  credits: Decimal,
  accounts: JournalPlanInput['accounts'] | null,
  loading: boolean,
): Problem | null {
  const own = group.find((p) => p.problem)?.problem;
  if (own) return own;
  if (written.length > JOURNAL_MAX_LINES) {
    return { code: 'too_many_lines', message: `trae ${thousands(written.length)} líneas y el máximo es ${thousands(JOURNAL_MAX_LINES)}` };
  }
  if (!debits.eq(credits)) {
    return { code: 'unbalanced', message: `no cuadra: débitos ${formatAmount(debits)}, créditos ${formatAmount(credits)}, diferencia ${formatAmount(debits.minus(credits).abs())}` };
  }
  if (written.length === 0) return { code: 'empty_entry', message: 'todas sus líneas están en cero' };
  if (debits.gt(ENTRY_TOTAL_MAX)) return { code: 'amount_too_big', message: 'supera el máximo de un asiento (9.999.999.999,99)' };
  if (accounts === null) return null;
  for (const p of written) {
    const account = accounts.get(p.code as string);
    if (!account || (loading && account.id === null)) {
      return { code: 'account_missing', message: `la cuenta ${p.code} no está en tu plan de cuentas: agrégala en Contabilidad → Plan de cuentas o escribe otra` };
    }
    if (!account.is_active) return { code: 'account_not_postable', message: `la cuenta ${p.code} está inactiva` };
    if (!account.accepts_entries) return { code: 'account_not_postable', message: `la cuenta ${p.code} no acepta movimiento` };
  }
  return null;
}

type DayState = { period_id: number } | { create: ReturnType<typeof monthPeriodOf> } | { problem: Problem };

function dayStates(input: JournalPlanInput): (date: string) => DayState {
  const { periods, locked_years, declarations } = input.calendar;
  const known = new Map<string, DayState>();
  const decide = (date: string): DayState => {
    const period = periods.find((p) => p.start <= date && date <= p.end);
    if (period && period.status !== 'open') return { problem: { code: 'period_closed', message: `el periodo ${period.name} está cerrado` } };
    const year = Number(date.slice(0, 4));
    if (locked_years.has(year)) return { problem: { code: 'period_closed', message: `el año ${year} ya tiene cierre anual` } };
    const declared = declarations.find((d) => d.start <= date && date <= d.end);
    if (declared) return { problem: { code: 'declaration_presented', message: `ya presentaste la declaración de su periodo (${declared.label})` } };
    if (period) return { period_id: period.id };
    const month = monthPeriodOf(date);
    const clash = periods.find((p) => p.name === month.name || (p.start <= month.end_date && p.end >= month.start_date));
    if (clash) return { problem: { code: 'period_missing', message: `ningún periodo cubre el ${formatDay(date)} y ${month.name} se cruza con «${clash.name}»` } };
    if (!input.may_create) return { problem: { code: 'period_missing', message: `no tienes permiso para crear el periodo ${month.name}` } };
    return { create: month };
  };
  return (date) => {
    const state = known.get(date) ?? decide(date);
    known.set(date, state);
    return state;
  };
}

/** Last day of the month after the one of `date`. */
export function endOfNextMonth(date: string): string {
  const [year, month] = date.split('-').map(Number);
  return new Date(Date.UTC(year, month + 1, 0)).toISOString().slice(0, 10);
}

// ── Initial stock (§6.5.1) ──────────────────────────────────────────────────

export interface StockComparison {
  date: string;
  /** Inventory the history says there was that day. */
  historical: Decimal;
  /** Value of the chosen loads up to that day. */
  loads: Decimal;
  difference: Decimal;
  before: Decimal;
  after: Decimal;
}

interface StockVerdict {
  days: StockComparison[];
  differs: boolean;
  /** Everything the sheets of the import and the opening balances say of the inventory. */
  history: Decimal;
  /** Why the chosen loads cannot be reverted. */
  blocked: string | null;
}

/** Sum of `amounts` up to and including each of `dates` (both ascending). */
function runningTotals(amounts: readonly DatedAmount[], dates: readonly string[]): Decimal[] {
  const sorted = [...amounts].sort((a, b) => a.date.localeCompare(b.date));
  let at = 0;
  let total = ZERO;
  return dates.map((date) => {
    for (; at < sorted.length && sorted[at].date <= date; at += 1) total = total.plus(sorted[at].net);
    return total;
  });
}

/** What reverting `groups` leaves in inventory when `entries` load. */
export function compareInitialStock(
  groups: readonly InitialStockGroup[],
  entries: readonly Pick<JournalEntryPlan, 'date' | 'inventory'>[],
  stock: Pick<InitialStockInput, 'books' | 'opening' | 'siblings'>,
): StockVerdict {
  const amounts = groups.flatMap((g) => g.amounts);
  const byDay = new Map<string, Decimal>();
  // Every sheet of the import together: one alone may bring only part of it.
  for (const e of [...entries.map((x) => ({ date: x.date, net: x.inventory })), ...(stock.siblings ?? [])]) {
    byDay.set(e.date, (byDay.get(e.date) ?? ZERO).plus(e.net));
  }
  const loading = [...byDay].map(([date, net]) => ({ date, net }));
  const chosen = [...new Set([...amounts.map((a) => a.date), ...groups.flatMap((g) => (g.coming ? [g.to] : []))])].sort();
  // And once everything is in: the books may move inventory after the loads.
  const last = [...chosen, ...stock.books.map((b) => b.date), ...loading.map((l) => l.date)].sort().at(-1);
  const dates = last && last !== chosen.at(-1) ? [...chosen, last] : chosen;
  const [history, opening, loads, books] = [loading, stock.opening, amounts, stock.books].map((of) => runningTotals(of, dates));
  const days = dates.map((date, i): StockComparison => {
    const historical = history[i].plus(opening[i]);
    return {
      date,
      historical,
      loads: loads[i],
      difference: historical.minus(loads[i]),
      before: books[i],
      after: books[i].plus(history[i]).minus(loads[i]),
    };
  });
  const compared = days.slice(0, chosen.length);
  const failing = groups.flatMap((g) => g.blocks);
  const contrary = days.find((d) => d.after.isNegative() && !d.after.isZero());
  const coming = groups.some((g) => g.coming);
  return {
    days: compared,
    history: [...loading, ...stock.opening].reduce((total, a) => total.plus(a.net), ZERO),
    differs: coming || compared.some((d) => !d.difference.isZero()),
    blocked:
      failing.length > 0
        ? `No se pueden revertir ${plural(failing.length, 'carga inicial', 'cargas iniciales')}: ${list(failing.map((b) => `${b.entry_number} (${b.message})`), 3)}. Pide el ajuste a tu contador`
        : contrary
          ? `Revertir la carga inicial dejaría el inventario en ${formatAmount(contrary.after)} al ${formatDay(contrary.date)}: tu archivo no trae ese inventario completo`
          : null,
  };
}

// ─── The plan ───────────────────────────────────────────────────────────────

export function planJournalEntries(input: JournalPlanInput): JournalPlan {
  const { decisions } = input;
  const loading = input.answered !== undefined;
  const rows = new Map<number, JournalRowOutcome>();
  const parsed = input.rows.map(parseRow);
  const cards: JournalCard[] = [];
  let pending: JournalCard | null = null;
  const excluded: JournalPlan['excluded'] = [];
  const skipRow = (row_id: number, code: ImportExclusionCode, message: string): void => {
    rows.set(row_id, { action: 'skip', issues: [issue(code, message)], account_code: rows.get(row_id)?.account_code ?? null });
  };
  const add = (card: Omit<JournalCard, 'impact'>, answered: boolean): void => {
    const full: JournalCard = { ...card, impact: 'high' };
    cards.push(full);
    if (!answered) pending ??= full;
  };
  for (const p of parsed) rows.set(p.row.id, { action: 'create', issues: [], account_code: p.code });
  const finish = (entries: JournalEntryPlan[] = [], extra: Partial<JournalPlan> = {}): JournalPlan => ({
    rows,
    entries,
    excluded,
    cards,
    pending,
    create_periods: [],
    revert_groups: [],
    notices: [...tableNotices(entries, excluded, input.shared_stores), ...stockNotices(entries, input)],
    ...extra,
  });

  if (input.accounting_excluded) {
    for (const p of parsed) skipRow(p.row.id, 'excluded_by_decision', 'No se carga: elegiste no cargar las tablas contables de esta importación.');
    return finish();
  }

  const live = parsed.filter((p) => {
    if (!p.total) return true;
    skipRow(p.row.id, 'total_row', 'Fila de total: no se carga.');
    return false;
  });
  let drafts = draftsOf(live, input);
  const last_date = drafts.map((d) => d.date).filter(Boolean).sort().at(-1) ?? null;
  const leave = (draft: Draft, { code, message }: Problem): void => {
    excluded.push({ reference: draft.reference, code, message });
    const said = `${draft.reference}: ${message}. El asiento completo no se carga.`;
    for (const id of draft.row_ids) skipRow(id, code, said);
  };
  const drop = (problem: (d: Draft) => Problem | null): void => {
    drafts = drafts.filter((d) => {
      const found = problem(d);
      if (found) leave(d, found);
      return !found;
    });
  };

  if (input.not_ready.length > 0) {
    const missing = input.not_ready.map((m) => m.message);
    add({ kind: 'fiscal_not_ready', message: `Antes de cargar contabilidad: ${missing.join(' ')}`, options: [], details: { missing } }, false);
  }

  drop((d) => d.problem);
  // What the person saw left out is not part of what they compared and accepted.
  const { kept_out } = input;
  if (kept_out) drop((d) => (d.lines.some((l) => kept_out.has(l.row_id)) ? { code: 'excluded_by_decision', message: 'quedó por fuera al revisar la importación' } : null));

  // 1. Entries without a voucher number: the grouping is confirmed (§6.5).
  const loose = drafts.filter((d) => !d.voucher);
  if (loose.length > 0) {
    const chosen = decisions.journal_grouping;
    add(
      {
        kind: 'journal_grouping',
        message: `Hay filas sin número de comprobante: las juntamos por fecha, documento y tercero en ${plural(loose.length, 'asiento', 'asientos')}`,
        options: [
          { value: JOURNAL_VALUES.group, label: 'Agruparlas así', description: `Por ejemplo: ${list(loose.map((d) => d.reference), 3)}.` },
          { value: JOURNAL_VALUES.exclude, label: 'No cargarlas', description: 'Sube el archivo con el número de comprobante para cargarlas.' },
        ],
        details: { count: loose.length },
      },
      chosen === JOURNAL_VALUES.group || chosen === JOURNAL_VALUES.exclude,
    );
    if (chosen === JOURNAL_VALUES.exclude) drop((d) => (d.voucher ? null : { code: 'excluded_by_decision', message: 'elegiste no cargar las filas sin número de comprobante' }));
  }

  // 2. Its date: closed or declared leaves the entry out.
  const stateOf = dayStates(input);
  drop((d) => {
    const state = stateOf(d.date);
    if ('problem' in state) return state.problem;
    d.period_id = 'period_id' in state ? state.period_id : null;
    return null;
  });

  // 3. Before the opening balance: it would count twice.
  const cutoff = input.opening_cutoff;
  const before = cutoff ? drafts.filter((d) => d.date <= cutoff) : [];
  if (cutoff && before.length > 0) {
    const chosen = decisions.opening_overlap;
    const day = formatDay(cutoff);
    const seen = !loading || (input.answered?.cutoff_date ?? '') >= cutoff;
    add(
      {
        kind: 'opening_overlap',
        message: `Estos ${plural(before.length, 'asiento es anterior', 'asientos son anteriores')} a tus saldos iniciales al ${day} y ${before.length === 1 ? 'contaría' : 'contarían'} dos veces`,
        options: [
          { value: JOURNAL_VALUES.exclude, label: 'Excluirlos', description: 'Recomendada: tus saldos iniciales ya los incluyen.' },
          { value: JOURNAL_VALUES.load_anyway, label: 'Cargarlos', description: 'Entiendo que se suman a los saldos iniciales.' },
        ],
        details: { count: before.length, cutoff_date: cutoff },
        subject: cutoff,
      },
      seen && (chosen === JOURNAL_VALUES.exclude || chosen === JOURNAL_VALUES.load_anyway),
    );
    if (chosen !== JOURNAL_VALUES.load_anyway) {
      drop((d) => (d.date <= cutoff ? { code: 'opening_overlap', message: `es anterior a tus saldos iniciales al ${day}, que ya lo incluyen` } : null));
    }
  }

  // The next two cards say what is going to enter: neither counts what
  // another answer already leaves out. So the load, which starts from the rows
  // the preview left, finds the same entries and the same figure.
  const later = leavesLater(input, stateOf);
  const owed_choice = decisions[PORTFOLIO_OVERLAP_KIND];
  const leaves_owed = owed_choice === JOURNAL_VALUES.exclude ? movesPortfolio(input.portfolio ?? []) : () => false;
  // Without an answer they show the recommended one, unless a later card was
  // already answered over them: taking them out would change what it said.
  const suggest = decisions.period === undefined && decisions.auto_entries_overlap === undefined;

  // Already in the books, from another import (N4).
  const { repeated } = input;
  const isRepeated = (d: Draft): boolean => !!repeated?.has(candidateOf(d).id);
  const twice = repeated?.size ? drafts.filter((d) => isRepeated(d) && !later(d) && !leaves_owed(d)) : [];
  if (repeated && twice.length > 0) {
    const chosen = decisions.journal_repeated;
    const again = repeatedAgainValue(markOfRepeated(twice));
    const known = (d: Draft): ImportedEntry => repeated.get(candidateOf(d).id) as ImportedEntry;
    const one = twice.length === 1;
    add(
      {
        kind: 'journal_repeated',
        message: `${one ? 'Este asiento ya está cargado' : `Estos ${thousands(twice.length)} asientos ya están cargados`} con el mismo comprobante, fecha y total: ${list(twice.map((d) => `${d.reference} (${known(d).entry_number}, importación #${known(d).run_number})`))}`,
        options: [
          { value: JOURNAL_VALUES.exclude, label: one ? 'Excluirlo' : 'Excluirlos', description: `Recomendada: ya ${one ? 'está' : 'están'} en tu contabilidad.` },
          { value: again, label: one ? 'Cargarlo otra vez' : 'Cargarlos otra vez', description: `Entiendo que ${one ? 'quedará contado' : 'quedarán contados'} dos veces.` },
        ],
        details: { count: twice.length, accounts: twice.slice(0, MAX_REPEATED).map((d) => candidateOf(d).id), entries: twice.slice(0, MAX_REPEATED).map((d) => ({ reference: d.reference, date: d.date, total: d.debits.toFixed(2), ...known(d) })) },
      },
      // At load, the ones it excludes are already out: whatever is left was never asked.
      chosen === again || (chosen === JOURNAL_VALUES.exclude && !loading),
    );
    if (chosen === JOURNAL_VALUES.exclude || (chosen !== again && suggest)) {
      drop((d) => {
        const found = later(d) ? undefined : repeated.get(candidateOf(d).id);
        return found ? { code: 'excluded_by_decision', message: `ya está cargado: es el asiento ${found.entry_number} de la importación #${found.run_number}` } : null;
      });
    }
  }

  // Already in the books as opening portfolio (PERLA-O6 c.9).
  const owed = portfolioCard(drafts.filter((d) => !later(d)), input.portfolio ?? []);
  if (owed) {
    // At load, the ones it excludes are already out: whatever is left was never asked.
    add(owed.card, owed_choice === owed.load || (owed_choice === JOURNAL_VALUES.exclude && !loading));
    if (owed_choice === JOURNAL_VALUES.exclude || (owed_choice !== owed.load && suggest)) {
      drop((d) => (owed.touches(d) && !later(d) ? { code: 'excluded_by_decision', message: `mueve ${owed.accounts} y esa cartera ya está cargada con su asiento` } : null));
    }
  }

  // 4. Periods to create, in one card.
  const missing = new Map<string, ReturnType<typeof monthPeriodOf>>();
  for (const d of drafts) {
    const state = stateOf(d.date);
    if ('create' in state) missing.set(state.create.start_date, state.create);
  }
  let create_periods = [...missing.values()].sort((a, b) => a.start_date.localeCompare(b.start_date));
  if (create_periods.length > 0) {
    const chosen = decisions.period;
    const names = create_periods.map((p) => p.name);
    const n = names.length;
    // At load, only the ones the card listed: another one was never accepted.
    const accepted = chosen === JOURNAL_VALUES.create && names.every((name) => input.answered?.new_periods.includes(name) ?? true);
    add(
      {
        kind: 'period',
        message: `Se ${n === 1 ? 'creará 1 periodo abierto' : `crearán ${n} periodos abiertos`}: ${list(names, 12)}. ${n === 1 ? 'Queda' : 'Quedan'} aunque deshagas la importación`,
        options: [
          { value: JOURNAL_VALUES.create, label: n === 1 ? 'Crear el periodo y seguir' : 'Crear los periodos y seguir' },
          { value: JOURNAL_VALUES.exclude, label: 'No cargar esos asientos' },
        ],
        details: { periods: names },
        subject: names.join(),
      },
      chosen === JOURNAL_VALUES.exclude || accepted,
    );
    if (chosen === JOURNAL_VALUES.exclude) {
      drop((d) => (d.period_id === null ? { code: 'period_missing', message: `elegiste no crear el periodo ${monthPeriodOf(d.date).name}` } : null));
      create_periods = [];
    } else if (loading && !accepted) create_periods = [];
  }

  // 5. Automatic entries of the same periods, and the initial stock.
  const overlap = overlapCard(drafts, last_date, input);
  if (overlap) {
    add(overlap.card, overlap.answered);
    if (overlap.choice.autos === 'exclude') {
      const names = new Map(overlap.periods.map((p) => [p.period_id, p]));
      drop((d) => {
        const period = d.period_id === null ? undefined : names.get(d.period_id);
        return period
          ? { code: 'auto_entries_overlap', message: `Vendix ya contabilizó ${plural(period.count, 'asiento automático', 'asientos automáticos')} en ${period.name}` }
          : null;
      });
    }
  }
  const difference = differenceCard(drafts, input);
  // An answer about one account is only its amount: the card it answered says which one.
  const other = input.answered?.difference_account && difference?.details?.account && input.answered.difference_account !== difference.details.account;
  if (difference) add(difference, !other && decisions.stock_difference === difference.options[0].value);
  const stock_choice = overlap?.choice.stock ?? readAutoEntriesChoice(decisions.auto_entries_overlap)?.stock;

  leftOutLines(drafts, input.excluded_rows ?? [], (row_id, said) => rows.get(row_id)?.issues.push(said));
  const entries = drafts.map(({ voucher: _voucher, problem: _problem, group_key: _group, ...entry }): JournalEntryPlan => {
    void _voucher;
    void _problem;
    void _group;
    return entry;
  });
  for (const entry of entries) {
    const posted = new Set(entry.lines.map((l) => l.row_id));
    for (const id of entry.row_ids) if (!posted.has(id)) skipRow(id, 'zero_balance', `${entry.reference}: línea en cero, no se contabiliza.`);
  }
  const head = entries.length > 0 ? rows.get(entries[0].lines[0].row_id) : undefined;
  if (head) {
    head.issues.push(issue('journal_summary', summaryOf(entries.length, excluded)));
    const about = entries.some((e) => e.lines.some((l) => SUBMODULES.some((group) => l.account_code.startsWith(group))));
    if (about) head.issues.push(issue('submodule_accounts', 'Estos asientos mueven inventario o cartera en contabilidad; no crean stock ni documentos de cartera'));
  }
  return finish(entries, {
    create_periods: create_periods.filter((p) => entries.some((e) => p.start_date <= e.date && e.date <= p.end_date)),
    revert_groups: stock_choice?.kind === 'revert' && entries.some((e) => e.moves_inventory) ? stock_choice.groups : [],
  });
}

/** Rows left out of an entry that still balances: it loads without them, and the person knows it. */
function leftOutLines(drafts: readonly Draft[], excluded_rows: readonly ImportStagingRow[], tell: (row_id: number, said: ImportRowIssue) => void): void {
  if (excluded_rows.length === 0) return;
  const out = new Map<string, Parsed[]>();
  for (const p of excluded_rows.map(parseRow)) {
    if (p.total || (p.debit.isZero() && p.credit.isZero())) continue;
    const group = out.get(p.key);
    if (group) group.push(p);
    else out.set(p.key, [p]);
  }
  const told = new Map<string, Set<string>>();
  for (const d of drafts) told.set(d.group_key, (told.get(d.group_key) ?? new Set<string>()).add(d.date));
  const first = new Set<string>();
  for (const d of drafts) {
    const left = out.get(d.group_key) ?? [];
    const dates = byPart(left, (date) => date);
    // Of another date: loose lines, or an entry of its own that stayed out whole. The number starts again every year.
    const loose = (date: string): boolean => !told.get(d.group_key)?.has(date) && yearOf(date) === yearOf(d.date) && !balanced(dates.get(date) ?? []);
    const head = !first.has(d.group_key);
    first.add(d.group_key);
    const mine = left.filter((p) => p.date === d.date || (head && (p.date === null || loose(p.date))));
    if (mine.length === 0) continue;
    const n = mine.length;
    tell(d.lines[0].row_id, issue('voucher_rows_left_out',
      `${d.reference}: dejaste por fuera ${plural(n, 'fila', 'filas')} de este comprobante (débitos ${formatAmount(sum(mine, 'debit'))}, créditos ${formatAmount(sum(mine, 'credit'))}). Sin ${n === 1 ? 'ella' : 'ellas'} sigue cuadrando: el asiento se carga sin ${n === 1 ? 'esa línea' : 'esas líneas'}.`));
  }
}

/** «Cargar 1.204 asientos cuadrados y descargar los 3 descuadrados». */
export function summaryOf(entries: number, excluded: readonly { code: ImportExclusionCode }[]): string {
  const load = `Cargar ${plural(entries, 'asiento cuadrado', 'asientos cuadrados')}`;
  const n = excluded.length;
  if (n === 0) return load;
  const unbalanced = excluded.every((e) => e.code === 'unbalanced');
  if (n === 1) return `${load} y descargar el ${unbalanced ? 'descuadrado' : 'que no se carga'}`;
  return `${load} y descargar los ${thousands(n)} ${unbalanced ? 'descuadrados' : 'que no se cargan'}`;
}

function tableNotices(entries: readonly JournalEntryPlan[], excluded: JournalPlan['excluded'], shared_stores: number | null): ImportTableNotice[] {
  if (entries.length + excluded.length === 0) return [];
  return [
    ...sharedBooksNotice(shared_stores),
    {
      key: IMPORT_TARGET_NOTICES.journalEntries,
      params: {
        entries: thousands(entries.length),
        excluded: thousands(excluded.length),
        lines: thousands(entries.reduce((n, e) => n + e.lines.length, 0)),
        debits: formatAmount(entries.reduce((total, e) => total.plus(e.debits), ZERO)),
        message: summaryOf(entries.length, excluded),
      },
    },
  ];
}

/** Whether a card further on already has the answer that leaves this entry out: no period for it, or one with automatic entries. */
function leavesLater(input: JournalPlanInput, stateOf: (date: string) => DayState): (d: Draft) => boolean {
  const { decisions } = input;
  const no_periods = decisions.period === JOURNAL_VALUES.exclude;
  const no_autos = readAutoEntriesChoice(decisions.auto_entries_overlap)?.autos === 'exclude';
  const busy = new Set(input.autos.filter((a) => a.count > 0).map((a) => a.period_id));
  return (d) => (no_periods && 'create' in stateOf(d.date)) || (no_autos && d.period_id !== null && busy.has(d.period_id));
}

/** Entries up to the cut-off of a portfolio of the books that move its account. */
const movesPortfolio = (portfolio: readonly LivePortfolio[]) => (d: Draft): boolean =>
  portfolio.some((p) => d.date <= p.until && d.lines.some((l) => l.account_code.startsWith(p.prefix)));

/** Entries the card of the repeated ones lists. */
const MAX_REPEATED = 100;
const markOfRepeated = (drafts: readonly Draft[]): string =>
  createHash('sha256').update(JSON.stringify(drafts.map((d) => candidateOf(d).id).sort())).digest('hex').slice(0, 12);

/**
 * Entries up to the cut-off that move the account of a portfolio already
 * loaded with its own entries: they would count it twice.
 */
function portfolioCard(drafts: readonly Draft[], portfolio: readonly LivePortfolio[]) {
  const moves = (d: Draft, p: LivePortfolio): boolean => movesPortfolio([p])(d);
  const found = portfolio
    .map((p) => {
      const own = drafts.filter((d) => moves(d, p));
      const lines = own.flatMap((d) => d.lines).filter((l) => l.account_code.startsWith(p.prefix));
      const net = lines.reduce((total, l) => total.plus(l.debit).minus(l.credit), ZERO);
      const others = otherAccountsText([...new Set(lines.map((l) => l.account_code))].sort(), p.accounts, p.advances);
      return { ...p, entries: own.length, others, net: p.side === 'debit' ? net : net.negated() };
    })
    .filter((p) => p.entries > 0);
  if (found.length === 0) return null;
  const touches = (d: Draft): boolean => found.some((p) => moves(d, p));
  const count = drafts.filter(touches).length;
  const accounts = both(found.map((p) => `${p.label} (${p.prefix})`));
  const load = portfolioLoadValue(found);
  const what = both([
    ...(found.some((p) => !p.advances) ? ['cartera de apertura'] : []),
    ...(found.some((p) => p.advances === 'wallets') ? ['saldos a favor de clientes'] : []),
    ...(found.some((p) => p.advances === 'layaway') ? ['planes separe'] : []),
  ]);
  const card: Omit<JournalCard, 'impact'> = {
    kind: PORTFOLIO_OVERLAP_KIND,
    message:
      `Ya cargaste ${what} con su asiento y ${plural(count, 'asiento de tu archivo mueve', 'asientos de tu archivo mueven')} la misma cuenta: contaría dos veces. ` +
      found.map((p) => `${p.label} (${p.prefix}) al ${formatDay(p.until)}: $${formatAmount(p.amount)} de ${portfolioOwnName(p.advances)} y $${formatAmount(p.net)} de estos asientos${p.others && `. ${p.others}`}`).join('. '),
    options: [
      { value: JOURNAL_VALUES.exclude, label: count === 1 ? 'No cargar ese asiento' : 'No cargar esos asientos', description: `Recomendada: ${accounts} se queda como está. Se dejan por fuera completos, también sus otras cuentas.` },
      { value: load, label: count === 1 ? 'Cargarlo' : 'Cargarlos', description: `Entiendo que ${accounts} suma los dos valores.` },
    ],
    details: { count, accounts: found.map((p) => ({ account: p.prefix, name: p.label, cutoff_date: p.until, portfolio: p.amount.toFixed(2), entries: p.net.toFixed(2) })) },
  };
  return { card, touches, load, accounts };
}

/** «$1.000 menos» / «$1.000 más». */
const lessOrMore = (difference: Decimal): string => `$${formatAmount(difference.abs())} ${difference.isNegative() ? 'más' : 'menos'}`;

/**
 * The import took out an initial stock that its entries do not bring whole,
 * not even with this sheet (PERLA-U311 Q2): the person fixes the sheet, or
 * accepts the difference by typing CARGAR.
 */
function differenceCard(drafts: readonly Draft[], input: JournalPlanInput): Omit<JournalCard, 'impact'> | null {
  const pending = input.gaps ?? [];
  const left_in = shareStockLines(pending, [...(input.gap_lines ?? []), ...stockLinesOf(drafts)]);
  const open = pending
    .map(({ prefix, run_number }) => ({ prefix, run_number, left: left_in.get(prefix)! }))
    .filter((g) => !g.left.isZero());
  if (open.length === 0) return null;
  const [{ prefix, run_number, left }] = open;
  // What is missing in one account is not made up for by what another one has left over.
  const short = open.filter((g) => g.left.gt(0));
  const total = (short.length > 0 ? short : open).reduce((sum, g) => sum.plus(g.left), ZERO);
  // One account, the usual: the answer is only its amount. The ones pending without a difference have nothing to accept.
  const several = open.length > 1;
  const runs = [...new Set(open.map((g) => g.run_number))];
  const what = several || prefix !== input.stock?.prefix
    ? both(open.map((g) => `${lessOrMore(g.left)} en la cuenta ${g.prefix}${runs.length > 1 ? ` (importación #${g.run_number})` : ''}`))
    : lessOrMore(left);
  const value = stockDifferenceValue(several ? open : left);
  const who = runs.length > 1 ? `Las importaciones ${both(runs.map((n) => `#${n}`))} revirtieron` : `La importación #${run_number} revirtió`;
  return {
    kind: 'stock_difference',
    message: `${who} tu inventario inicial y, con esta hoja como está, el inventario queda en ${what} de lo que traían sus asientos. Mientras tanto ese mes no se puede cerrar. Corrige la hoja o acepta la diferencia`,
    options: [{ value, label: 'Aceptar la diferencia', description: `Entiendo que mi inventario en contabilidad queda en ${what} y que lo ajusta mi contador.` }],
    details: {
      missing: total.toFixed(2),
      run_number,
      ...(several ? { accounts: open.map((g) => ({ account: g.prefix, missing: g.left.toFixed(2), run_number: g.run_number })) } : { account: prefix }),
    },
    // The same amount in another account is another question.
    subject: stockDifferenceValue(open),
  };
}

const accountsText = (accounts: StockElsewhere['accounts']): string => list(accounts.map((a) => `${`${a.code} ${a.name}`.trim()} ($${formatAmount(a.amount)})`));

/** What the person has to know of their initial stock although nothing is asked (PERLA-U311 Q3, N3). */
function stockNotices(entries: readonly JournalEntryPlan[], input: JournalPlanInput): ImportTableNotice[] {
  if (entries.length === 0) return [];
  const out: ImportTableNotice[] = [];
  const { elsewhere, counted_prefix } = input;
  if (elsewhere && elsewhere.count > 0) out.push(elsewhereNotice(elsewhere));
  if (counted_prefix) {
    const group = counted_prefix.slice(0, 2);
    const others = new Map<string, Decimal>();
    for (const { account_code, debit, credit } of entries.flatMap((e) => e.lines)) {
      if (!account_code.startsWith(group) || account_code.startsWith(counted_prefix)) continue;
      others.set(account_code, (others.get(account_code) ?? ZERO).plus(debit).minus(credit));
    }
    if (others.size > 0) {
      const accounts = [...others].sort(([a], [b]) => a.localeCompare(b)).map(([code, amount]) => ({ code, name: input.accounts.get(code)?.name ?? '', amount }));
      out.push({
        key: IMPORT_TARGET_NOTICES.inventoryOtherAccounts,
        params: {
          accounts: String(accounts.length),
          message: `Tu archivo mueve inventario en ${accounts.length === 1 ? 'una cuenta distinta' : 'cuentas distintas'} de la que usa tu inventario inicial (${counted_prefix}): ${accountsText(accounts)}. No se revierte nada por ${accounts.length === 1 ? 'ella' : 'ellas'}: si es la misma mercancía que ya cargaste, contaría dos veces. Revísalo con tu contador`,
        },
      });
    }
  }
  return out;
}

/** Q3: also told when the entries load, where the preview could not know it. */
export function elsewhereNotice({ count, accounts }: StockElsewhere): ImportTableNotice {
  const value = accounts.reduce((total, a) => total.plus(a.amount), ZERO);
  const one = count === 1;
  const which = `${one ? '1 carga inicial de inventario no está' : `${thousands(count)} cargas iniciales de inventario no están`} en tu cuenta de inventario`;
  const why = `No se ${one ? 'revierte' : 'revierten'} con esta importación y su patrimonio contaría dos veces con el de tus asientos: ${one ? 'reclasifícala o anúlala' : 'reclasifícalas o anúlalas'} en Contabilidad → Asientos`;
  return {
    key: IMPORT_TARGET_NOTICES.initialStockElsewhere,
    params: {
      loads: String(count),
      message: `${which}, por $${formatAmount(value)}: ${one ? 'está' : 'están'} en ${accountsText(accounts)}. ${why}`,
      general: `${which}. ${why}, o pídelo a quien pueda ver los asientos de tu contabilidad`,
    },
  };
}

interface Overlap {
  card: Omit<JournalCard, 'impact'>;
  answered: boolean;
  /** What the plan does: the answer, or the recommended option while there is none. */
  choice: AutoEntriesChoice;
  periods: { period_id: number; name: string; count: number }[];
}

/** Days the card lists; the ones that do not match go first. */
const MAX_COMPARED_DAYS = 31;

function overlapCard(drafts: readonly Draft[], last_date: string | null, input: JournalPlanInput): Overlap | null {
  const used = new Set(drafts.map((d) => d.period_id));
  const periods = input.autos.filter((a) => a.count > 0 && used.has(a.period_id));
  const busy = new Set(periods.map((p) => p.period_id));
  const outside = drafts.filter((d) => d.period_id === null || !busy.has(d.period_id));
  const { stock } = input;
  /** Entries that load under each answer about the automatic ones. */
  const under = (autos: AutoEntriesChoice['autos']) => (autos === 'exclude' ? outside : drafts);
  const asksStock = (autos: AutoEntriesChoice['autos']) => !!stock && stock.groups.length > 0 && under(autos).some((d) => d.moves_inventory);
  const autosAnswers: AutoEntriesChoice['autos'][] = periods.length > 0 ? ['exclude', 'import_anyway'] : [null];
  if (periods.length === 0 && !asksStock(null)) return null;

  const last = [last_date, stock?.siblings_last].filter((d): d is string => !!d).sort().at(-1);
  const limit = last ? endOfNextMonth(last) : '';
  const known = stock?.groups ?? [];
  const suggested = known.filter((g) => g.to <= limit);
  const asked = readAutoEntriesChoice(input.decisions.auto_entries_overlap);
  // The ones the person picked, to give them their own figures before CARGAR.
  const picks = asked?.stock?.kind === 'revert' && !sameGroups(asked.stock.groups, suggested) ? asked.stock.groups : (input.picked ?? []);
  const picked = known.filter((g) => picks.includes(g.key));
  const offers = [
    { groups: suggested, label: 'Cargar los asientos completos y revertir la carga inicial' },
    ...(picked.length > 0 && picked.length === picks.length && !sameGroups(picks, suggested)
      ? [{ groups: picked, label: 'Cargar los asientos completos y revertir solo las cargas que elegiste' }]
      : []),
  ].filter((o) => o.groups.length > 0);
  const compare = (groups: readonly InitialStockGroup[], autos: AutoEntriesChoice['autos']) =>
    compareInitialStock(groups, under(autos), stock as InitialStockInput);

  const options: ImportDecisionOption[] = [];
  const notes = new Set<string>();
  const verdicts = new Map<string, StockVerdict>();
  const autosLabel = { exclude: 'Excluir esos periodos', import_anyway: 'Importar igual' } as const;
  const autosNote = { exclude: 'Vendix ya los contabilizó.', import_anyway: 'Entiendo que esos meses quedarán contabilizados dos veces.' } as const;
  for (const autos of autosAnswers) {
    const lead = autos ? autosLabel[autos] : null;
    if (!asksStock(autos)) {
      options.push({ value: writeAutoEntriesChoice({ autos, stock: null }), label: lead as string, description: autos ? autosNote[autos] : undefined });
      continue;
    }
    const join = (label: string): string => (lead ? `${lead} · ${label.charAt(0).toLowerCase()}${label.slice(1)}` : label);
    for (const { groups, label } of offers) {
      const verdict = compare(groups, autos);
      const why = deniedText(input) ?? verdict.blocked;
      if (why) {
        notes.add(why);
        continue;
      }
      const value = writeAutoEntriesChoice({ autos, stock: { kind: 'revert', groups: groups.map((g) => g.key), differs: verdict.differs, mark: markOf(groups, verdict) } });
      verdicts.set(value, verdict);
      const count = groups.reduce((n, g) => n + g.count, 0);
      options.push({
        value,
        label: join(label),
        description: `${autos ? `${autosNote[autos]} ` : ''}Se ${count === 1 ? 'revierte 1 asiento' : `revierten ${thousands(count)} asientos`} de inventario inicial (${list(groups.map((g) => g.label), 3)}). ${verdictText(verdict, groups)}`,
      });
    }
    options.push({
      value: writeAutoEntriesChoice({ autos, stock: { kind: 'keep' } }),
      label: join('Cargar todo'),
      description: 'Entiendo que el inventario quedará contado dos veces.',
    });
  }

  const details_groups = (stock?.groups ?? []).map((g) => ({
    key: g.key,
    label: g.label,
    store: g.store_name,
    from: g.from,
    to: g.to,
    count: g.count,
    amount: g.coming ? null : g.amounts.reduce((t, a) => t.plus(a.net), ZERO).toFixed(2),
    selected: g.to <= limit,
    ...(g.foreign ? { other_store: true } : {}),
    blocked: g.blocks.slice(0, 5),
  }));
  const with_stock = autosAnswers.some(asksStock);
  const { holds, compared } = answerHolds(asked, input, { options, periods, compare, asksStock, groups: with_stock ? details_groups : [] });
  const fallback = readAutoEntriesChoice(options[0]?.value) ?? { autos: null, stock: null };
  const choice = holds && asked ? asked : fallback;
  const shown = compared ?? verdicts.get(options[0]?.value ?? '') ?? [...verdicts.values()][0];

  const messages: string[] = [];
  if (periods.length > 0) {
    messages.push(`En ${list(periods.map((p) => p.name), 6)} Vendix ya contabilizó ${plural(periods.reduce((n, p) => n + p.count, 0), 'asiento automático', 'asientos automáticos')}`);
  }
  if (with_stock) messages.push('Tu archivo mueve inventario y ya tienes inventario inicial contabilizado: contaría dos veces');
  if (with_stock && input.shared_stores !== null) messages.push(sharedBooksText(input.shared_stores));
  messages.push(...notes);
  return {
    choice,
    answered: holds,
    periods,
    card: {
      kind: 'auto_entries_overlap',
      message: messages.join('. '),
      options,
      details: {
        periods: periods.map((p) => ({ id: p.period_id, name: p.name, count: p.count })),
        groups: with_stock ? details_groups : [],
        // The screen offers to pick loads only to who may revert them; the server decides all the same.
        can_void: input.may_void,
        ...(with_stock && picked.length > 0 ? { picked: picked.map((g) => g.key) } : {}),
        ...(shown ? { comparison: comparisonOf(shown) } : {}),
      },
      subject: JSON.stringify([
        periods.map((p) => p.period_id).sort((a, b) => a - b),
        with_stock ? details_groups.map((g) => `${g.key}${g.selected ? '*' : ''}`).sort() : [],
      ]),
    },
  };
}

const sameGroups = (keys: readonly string[], groups: readonly InitialStockGroup[]): boolean =>
  keys.length === groups.length && groups.every((g) => keys.includes(g.key));

/** Why this person may not revert these loads. */
function deniedText(input: Pick<JournalPlanInput, 'may_void' | 'shared_stores'>): string | null {
  if (input.may_void) return null;
  return `No tienes permiso para anular asientos${input.shared_stores === null ? '' : ' de la organización'}: pide a quien lo tenga que revierta la carga inicial`;
}

/**
 * What the person accepts with an answer: the loads of each group and the
 * difference of each day. Of the loads this import brings only the history is
 * known beforehand, so it stands for the difference.
 */
function markOf(groups: readonly InitialStockGroup[], verdict: StockVerdict): string {
  const mine = (g: InitialStockGroup): boolean => !!(g.coming || g.own);
  // Which stores it reaches is known when it loads: beforehand it is one thing, «this import».
  const loads = [
    ...groups.filter((g) => !mine(g)).map((g) => [g.key, g.count, g.amounts.reduce((t, a) => t.plus(a.net), ZERO).toFixed(2)]),
    ...(groups.some(mine) ? [['own']] : []),
  ].sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return stockMark([loads, groups.some(mine) ? verdict.history.toFixed(2) : verdict.days.map((d) => [d.date, d.difference.toFixed(2)])]);
}

function verdictText(verdict: StockVerdict, groups: readonly InitialStockGroup[]): string {
  if (groups.some((g) => g.coming)) return 'El inventario inicial de esta misma importación se compara al cargar.';
  const day = verdict.days.find((d) => !d.difference.isZero()) ?? (verdict.days.at(-1) as StockComparison);
  const balance = `Inventario al ${formatDay(day.date)}: ${formatAmount(day.before)} hoy, ${formatAmount(day.after)} después.`;
  return day.difference.isZero()
    ? `El histórico y la carga inicial coinciden. ${balance}`
    : `No coinciden: el histórico deja ${formatAmount(day.historical)} y la carga inicial es ${formatAmount(day.loads)} (diferencia ${formatAmount(day.difference.abs())}, la ajusta tu contador). ${balance}`;
}

const comparisonOf = (verdict: StockVerdict) =>
  [...verdict.days]
    .sort((a, b) => Number(a.difference.isZero()) - Number(b.difference.isZero()) || a.date.localeCompare(b.date))
    .slice(0, MAX_COMPARED_DAYS)
    .map((d) => ({
      date: d.date,
      historical: d.historical.toFixed(2),
      loads: d.loads.toFixed(2),
      difference: d.difference.toFixed(2),
      before: d.before.toFixed(2),
      after: d.after.toFixed(2),
    }));

/**
 * Whether the answer still says what to do with everything the card asks. At
 * load, a period or a group of loads the card did not list was never accepted.
 */
function answerHolds(
  asked: AutoEntriesChoice | null,
  input: JournalPlanInput,
  card: {
    options: readonly ImportDecisionOption[];
    periods: readonly { period_id: number }[];
    groups: readonly { key: string }[];
    compare: (groups: readonly InitialStockGroup[], autos: AutoEntriesChoice['autos']) => StockVerdict;
    asksStock: (autos: AutoEntriesChoice['autos']) => boolean;
  },
): { holds: boolean; compared?: StockVerdict } {
  if (!asked) return { holds: false };
  const { answered } = input;
  const value = writeAutoEntriesChoice(asked);
  if (!answered && !card.options.some((o) => o.value === value)) return { holds: false };
  if (card.periods.length > 0 && !asked.autos) return { holds: false };
  if (answered && !card.periods.every((p) => answered.periods.includes(p.period_id))) return { holds: false };
  if (!card.asksStock(asked.autos)) return { holds: true };
  if (answered && !card.groups.every((g) => answered.groups.includes(g.key))) return { holds: false };
  if (!asked.stock) return { holds: false };
  if (asked.stock.kind === 'keep') return { holds: true };
  const { groups: keys, mark } = asked.stock;
  const groups = (input.stock?.groups ?? []).filter((g) => keys.includes(g.key));
  // None of them counts any more: there is nothing left to revert.
  if (groups.length === 0) return { holds: !!answered };
  const verdict = card.compare(groups, asked.autos);
  return { holds: deniedText(input) === null && verdict.blocked === null && mark === markOf(groups, verdict), compared: verdict };
}
