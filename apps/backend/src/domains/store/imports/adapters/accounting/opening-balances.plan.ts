import { createHash } from 'crypto';
import { Prisma } from '@prisma/client';
import { DEFAULT_ACCOUNT_MAPPINGS } from '../../../../../common/services/data/default-account-mappings.data';
import {
  ENTRY_TOTAL_MAX,
  ENTRY_TOTAL_MAX_MESSAGE,
  type ExistingOpening,
} from '../../../accounting/journal-entries/journal-entries.service';
import type {
  FieldSpec,
  ImportDecisionKind,
  ImportDecisionOption,
  ImportRowIssue,
  ImportStagingRow,
  ImportTableNotice,
} from '../../contracts/imports-contract';
import { parseNumberCell } from '../../normalize/value-parsers';
import { IMPORT_TARGET_NOTICES, importDecisionKey, type ImportTargetCard } from '../../staging/staging.types';
import { PARTY_TAX_ID_TOO_LONG, partyTaxId, partyTaxIdTooLong } from './accounting-table-reader';
import { classTypeNature, normalizeChartCode, parseNature } from './chart-of-accounts.import-target';
import {
  ACCOUNT_GROUP_DIGITS,
  NOT_IN_FILE,
  attributeRecorded,
  compareLeaves,
  discountRecorded,
  isBelow,
  sameGroup,
  type BalanceRow,
  type ComparedLeaf,
  type RecordedAccount,
  type RecordedAmount,
  type RecordedSource,
} from './double-count.rule';

/**
 * Rules of the opening balance (odd/tasks/importador-universal.md §6.3, §6.7;
 * u3-10), without a database: the preview and the load decide with the same
 * function. The adapter (`opening-balances.import-target.ts`) reads what it
 * needs and writes the entry.
 *
 * No account is chosen by a fixed code (CONTRATO-CONTABLE): the balancing
 * account is the one `opening_balance.equity` resolves to, and the groups the
 * notices talk about come from the default code of each module's key.
 */

type Decimal = Prisma.Decimal;
const D = (value: Prisma.Decimal.Value): Decimal => new Prisma.Decimal(value);
const ZERO = D(0);

export type Side = 'debit' | 'credit';
export const SIDE_LABEL: Record<Side, string> = { debit: 'débito', credit: 'crédito' };

/** `1250000.5` → `1.250.000,5`. */
export function formatAmount(value: Prisma.Decimal.Value): string {
  const [whole, cents] = D(value).toDecimalPlaces(2).abs().toFixed(2).split('.');
  const shown = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.');
  const tail = cents.replace(/0+$/, '');
  return `${D(value).isNegative() && !D(value).isZero() ? '−' : ''}${shown}${tail ? `,${tail}` : ''}`;
}
export const formatDay = (iso: string): string => iso.split('-').reverse().join('/');

// ─── Fields ─────────────────────────────────────────────────────────────────

/** The Siigo and World Office profiles map to these keys. */
export const OPENING_BALANCES_IMPORT_FIELDS: readonly FieldSpec[] = [
  {
    key: 'account_code',
    label: 'Cuenta',
    type: 'text',
    required: true,
    synonyms: ['cuenta', 'codigo', 'código', 'codigo cuenta', 'código cuenta', 'codigo contable', 'código contable', 'cuenta contable', 'puc', 'account'],
    examples: ['110505'],
    max_length: 40,
  },
  {
    key: 'account_name',
    label: 'Nombre de la cuenta',
    type: 'text',
    required: false,
    synonyms: ['nombre cuenta', 'nombre de la cuenta', 'nombre cuenta contable', 'descripcion', 'descripción'],
    examples: ['Caja general'],
    max_length: 255,
  },
  {
    key: 'previous_balance',
    label: 'Saldo anterior',
    type: 'money',
    required: false,
    synonyms: ['saldo anterior', 'saldo inicial', 'anterior'],
    examples: ['1.000.000'],
  },
  {
    key: 'debit',
    label: 'Débito',
    type: 'money',
    required: false,
    synonyms: ['debito', 'débito', 'debitos', 'débitos', 'debe', 'movimiento debito', 'movimiento débito', 'debit'],
    examples: ['300.000'],
  },
  {
    key: 'credit',
    label: 'Crédito',
    type: 'money',
    required: false,
    synonyms: ['credito', 'crédito', 'creditos', 'créditos', 'haber', 'movimiento credito', 'movimiento crédito', 'credit'],
    examples: ['200.000'],
  },
  {
    key: 'final_balance',
    label: 'Saldo final',
    type: 'money',
    required: false,
    synonyms: ['saldo final', 'nuevo saldo', 'saldo', 'saldo actual', 'saldo a la fecha', 'balance'],
    examples: ['1.100.000'],
  },
  {
    key: 'nature',
    label: 'Naturaleza',
    type: 'text',
    required: false,
    synonyms: ['naturaleza', 'db/cr', 'debito/credito', 'débito/crédito', 'nature'],
    examples: ['Débito', 'Crédito'],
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

export const OPENING_DECISION_KINDS = [
  'fiscal_not_ready',
  'period',
  'balance_columns',
  'balance_sign',
  'result_accounts',
  'opening_plug',
  'opening_exists',
  'opening_overlap',
  'opening_double_count',
] as const satisfies readonly ImportDecisionKind[];
export type OpeningDecisionKind = (typeof OPENING_DECISION_KINDS)[number];

export interface OpeningCard extends ImportTargetCard {
  kind: OpeningDecisionKind;
  impact: 'high';
}

/** Short mark of a list that is part of an answer. */
export const markOf = (list: readonly (string | number)[]): string => createHash('sha256').update(list.join()).digest('hex').slice(0, 8);

export const OPENING_VALUES = {
  /** The one the staging already reads as «leave this out». */
  skip: 'skip',
  fix: 'fix',
  load: 'load',
  load_december: 'load_december',
  load_anyway: 'load_anyway',
  exclude: 'exclude',
  /**
   * With older openings beside it, their ids are part of the answer: one that
   * appears later asks again. The `+` also asks for the typed confirmation
   * (`ImportStagingDecisionsService`): those balances will be there twice.
   */
  replace: (entry_id: number, beside: readonly number[] = []) =>
    `replace:${entry_id}${beside.length > 0 ? `+${markOf([...beside].sort((a, b) => a - b))}` : ''}`,
  /** `opening_double_count`: each leaf loads what the file brings minus what is recorded (§6.4). */
  discount: 'discount',
  /** The list is part of the answer: another account on the wrong side asks again. */
  sides_ok: (list: readonly string[]) => `sides_ok:${markOf(list)}`,
  /** Accounts, what they have recorded and what the file brings in their group: another figure asks again. */
  absent_ok: (list: readonly string[]) => `absent_ok:${markOf(list)}`,
  /** Opening portfolio: people the store does not have. Another one asks again. */
  leave_out: (list: readonly string[]) => `leave_out:${markOf(list)}`,
  /** Account, amount and side: another difference asks again. */
  plug: (code: string, amount: Decimal, side: Side) => `plug:${code}:${amount.toFixed(2)}:${side}`,
} as const;

/** «Reemplazar» takes that one out of the books. */
export const replacesOpening = (answer: string | undefined, entry_id: number): boolean => answer?.split('+')[0] === `replace:${entry_id}`;

type BalanceColumns = 'final' | 'debit_credit' | 'previous';
type SignConvention = 'debit_positive' | 'nature';

const CONVENTION_LABEL: Record<SignConvention, string> = {
  debit_positive: 'positivo es débito y negativo es crédito',
  nature: 'positivo es el lado normal de cada cuenta',
};

// ─── Cut-off date and period (§6.3 «Fecha y periodo») ───────────────────────

const MONTHS = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];
const pad = (n: number): string => String(n).padStart(2, '0');
export const isIsoDay = (value: unknown): value is string => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
};
const dayBefore = (iso: string): string => {
  const date = new Date(`${iso}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
};

/** The month of a day, as the period the importer creates. */
export function monthPeriodOf(iso: string): { name: string; start_date: string; end_date: string } {
  const [year, month] = iso.split('-').map(Number);
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    name: `${MONTHS[month - 1]} ${year}`,
    start_date: `${year}-${pad(month)}-01`,
    end_date: `${year}-${pad(month)}-${pad(last)}`,
  };
}

export interface OpeningPeriod {
  id: number;
  name: string;
  status: string;
  /** AAAA-MM-DD. */
  start: string;
  end: string;
}

export interface OpeningCutoffInput {
  /** What the person wrote in «Datos del documento». */
  assigned: string | null;
  /** What the document says. */
  detected: string | null;
  /** Answer of the `period` card. */
  chosen: string | null;
  periods: readonly OpeningPeriod[];
  /** Years with an annual close. */
  locked_years: ReadonlySet<number>;
  /** Presented declarations. */
  declarations: readonly { start: string; end: string; label: string }[];
  today: string;
  /** Whether this person may create periods (default: yes). */
  may_create?: boolean;
}

export interface OpeningCutoff {
  date: string;
  /** Open period that covers it. */
  period_id: number | null;
  /** Period the pre-step creates once the person accepts it. */
  create: { name: string; start_date: string; end_date: string } | null;
  error: string | null;
  card: OpeningCard | null;
}

type DayState =
  | { kind: 'open'; period_id: number }
  | { kind: 'create'; period: ReturnType<typeof monthPeriodOf> }
  | { kind: 'error'; message: string };

function dayState(date: string, input: OpeningCutoffInput): DayState {
  const period = input.periods.find((p) => p.start <= date && date <= p.end);
  if (period && period.status !== 'open') {
    return { kind: 'error', message: `El periodo ${period.name} está cerrado` };
  }
  const year = Number(date.slice(0, 4));
  if (input.locked_years.has(year)) {
    return { kind: 'error', message: `El año ${year} ya tiene cierre anual: elige otra fecha de corte` };
  }
  const declared = input.declarations.find((d) => d.start <= date && date <= d.end);
  if (declared) {
    return { kind: 'error', message: `Ya presentaste la declaración de ese periodo (${declared.label})` };
  }
  if (period) return { kind: 'open', period_id: period.id };
  const month = monthPeriodOf(date);
  const clash = input.periods.find(
    (p) => p.name === month.name || (p.start <= month.end_date && p.end >= month.start_date),
  );
  if (clash) {
    return {
      kind: 'error',
      message: `Ningún periodo contable cubre el ${formatDay(date)} y ${month.name} se cruza con «${clash.name}»: ajústalo en Contabilidad → Periodos`,
    };
  }
  if (input.may_create === false) {
    return { kind: 'error', message: `No tienes permiso para crear el periodo ${month.name}: pide que lo creen en Contabilidad → Periodos` };
  }
  return { kind: 'create', period: month };
}

/** Last day of the month before the first open period; without any, of last month. */
export function suggestedCutoff(periods: readonly OpeningPeriod[], today: string): string {
  const open = periods.filter((p) => p.status === 'open').map((p) => p.start).sort();
  return dayBefore(`${(open[0] ?? today).slice(0, 7)}-01`);
}

const willCreate = (name: string): string =>
  `Se creará el periodo ${name}. Este periodo queda aunque deshagas la importación`;

/**
 * The cut-off date: what the person wrote, else what the document says, else
 * one the person picks (the suggested one goes first). A date nobody gave is
 * always asked: the whole balance is booked on it.
 */
export function decideOpeningCutoff(input: OpeningCutoffInput): OpeningCutoff {
  const explicit = input.assigned ?? input.detected;
  const of = (date: string, state: DayState, card: OpeningCard | null): OpeningCutoff => ({
    date,
    period_id: state.kind === 'open' ? state.period_id : null,
    create: state.kind === 'create' ? state.period : null,
    error: state.kind === 'error' ? state.message : null,
    card,
  });
  const card = (message: string, options: ImportDecisionOption[], suggested: string, new_periods: Record<string, string>): OpeningCard => ({
    kind: 'period',
    impact: 'high',
    message,
    options,
    // By date: the period choosing it creates; a date whose period is open is not here.
    details: { suggested_date: suggested, new_periods },
  });

  if (explicit) {
    const state = dayState(explicit, input);
    if (state.kind !== 'create') return of(explicit, state, null);
    return of(explicit, state, card(willCreate(state.period.name), [
      { value: explicit, label: 'Crear y seguir', description: `Fecha de corte ${formatDay(explicit)}. Para usar otra, cámbiala en «Datos del documento».` },
    ], explicit, { [explicit]: state.period.name }));
  }

  const suggested = suggestedCutoff(input.periods, input.today);
  const days = [suggested, `${Number(input.today.slice(0, 4)) - 1}-12-31`];
  for (let end = dayBefore(`${input.today.slice(0, 7)}-01`), i = 0; i < 12; i += 1, end = dayBefore(`${end.slice(0, 7)}-01`)) days.push(end);
  if (isIsoDay(input.chosen)) days.push(input.chosen);
  const usable = [...new Set(days)]
    .map((date) => ({ date, state: dayState(date, input) }))
    .filter((d) => d.state.kind !== 'error');
  if (usable.length === 0) return of(suggested, dayState(suggested, input), null);
  const picked = usable.find((d) => d.date === input.chosen) ?? usable[0];
  const options = usable.map(({ date, state }) => ({
    value: date,
    label: `Al ${formatDay(date)}`,
    description: state.kind === 'create' ? `${willCreate(state.period.name)}.` : 'El periodo ya está abierto.',
  }));
  const new_periods = Object.fromEntries(usable.flatMap(({ date, state }) => (state.kind === 'create' ? [[date, state.period.name]] : [])));
  const note = picked.state.kind === 'create' ? ` ${willCreate(picked.state.period.name)}` : '';
  return of(picked.date, picked.state, card(`¿A qué fecha de corte están estos saldos? Sugerida: ${formatDay(usable[0].date)}.${note}`, options, usable[0].date, new_periods));
}

// ─── Plan ───────────────────────────────────────────────────────────────────

export interface OpeningAccount {
  /** `null`: the chart table of this import creates it. */
  id: number | null;
  code: string;
  name: string;
  account_type: string;
  nature: Side;
  accepts_entries: boolean;
  is_active: boolean;
  parent_code?: string | null;
  bank_linked?: boolean;
}

export interface OpeningFound extends ExistingOpening {
  /** Loaded by a run still inside its window, and this person may undo it. */
  replaceable?: boolean;
  /** «#120» of that run. */
  run_number?: number | null;
}

export interface OpeningPlanInput {
  /** Every row of the table that is not excluded. */
  rows: readonly ImportStagingRow[];
  /** The excluded ones: they do not load, but they still tell which rows are totals. */
  excluded_rows?: readonly ImportStagingRow[];
  /** Customer balances and plans that loaded without entry because the balance being replaced brought them. */
  without_entry?: string | null;
  /** What the entries of the initial stock, of the opening portfolio and of the customer balances left before this run (§6.4). */
  recorded?: readonly RecordedAmount[];
  accounts: ReadonlyMap<string, OpeningAccount>;
  decisions: Partial<Record<string, string>>;
  cutoff: OpeningCutoff;
  /** Account `opening_balance.equity` resolves to, and the code it is set to. */
  equity: { account: { code: string; name: string } | null; configured_code: string | null };
  openings: readonly OpeningFound[];
  /** Other posted entries up to the cut-off date. */
  overlap_count: number;
  /** Another table of the run already brings the opening of this entity. */
  repeated_table: boolean;
  /** `puc_seed` = «No cargar las tablas contables». */
  accounting_excluded: boolean;
  /** What accounting still lacks, apart from what this import brings. */
  not_ready: readonly { code: string; message: string }[];
  /** What the run or the store already has of each module. */
  has: { stock: boolean; receivables: boolean; payables: boolean };
  /** Load only: rows the preview left out. */
  kept_out?: ReadonlySet<number>;
}

export interface OpeningLine {
  row_id: number | null;
  account_code: string;
  account_id: number | null;
  description: string | null;
  debit: Decimal;
  credit: Decimal;
  third_party_tax_id: string | null;
  third_party_name: string | null;
}

export interface OpeningRowOutcome {
  action: 'create' | 'skip' | 'error';
  issues: ImportRowIssue[];
  account_code: string | null;
}

export interface OpeningPlan {
  rows: Map<number, OpeningRowOutcome>;
  cards: OpeningCard[];
  /** The card without a valid answer, if any. */
  pending: OpeningCard | null;
  /** Kinds of every card without a valid answer; `pending` is the first one. */
  unanswered: OpeningCard['kind'][];
  table_errors: string[];
  lines: OpeningLine[];
  debits: Decimal;
  credits: Decimal;
  /** «Débitos · Créditos · Diferencia» and the balancing line, for the notices of the table (§6.3, D16). */
  notices: ImportTableNotice[];
}

interface Parsed {
  row: ImportStagingRow;
  code: string | null;
  name: string | null;
  previous: Decimal | null;
  debit: Decimal | null;
  credit: Decimal | null;
  final: Decimal | null;
  nature: Side | null;
  tax_id: string | null;
  party: string | null;
  outcome: OpeningRowOutcome;
  /** Balance as debit (+) / credit (−). */
  net: Decimal;
  /** What rounding to cents took out of each figure (as written − rounded). */
  cut: Partial<Record<Figure, Decimal>>;
}

type Figure = 'previous' | 'debit' | 'credit' | 'final';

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

/** Tells the side of a row whose file does not write it: it is not something to review. */
export const OPENING_SIDE_ISSUE = 'opening_side';

const TOTAL_LABEL = /^(sumas?|sub ?total(es)?|total(es)?|gran total)\b/i;

/** Two digits of the group a mapping key posts to by default. */
const groupOf = (key: string): string => DEFAULT_ACCOUNT_MAPPINGS[key].code.slice(0, 2);
const accountOf = (key: string): string => DEFAULT_ACCOUNT_MAPPINGS[key].code.slice(0, 4);

const INVENTORY = groupOf('inventory.adjusted.inventory');
const RECEIVABLES = groupOf('payment.received.accounts_receivable');
const PAYABLES = groupOf('ap.payment.accounts_payable');
const FIXED_ASSETS = groupOf('disposal.fixed_asset.asset_cost');
const PAYROLL = [
  groupOf('payroll.approved.salaries_payable'),
  accountOf('payroll.approved.health_payable'),
  accountOf('payroll.approved.pension_payable'),
];

function parse(row: ImportStagingRow): Parsed {
  const data = row.data ?? {};
  const issues: ImportRowIssue[] = [];
  const cut: Parsed['cut'] = {};
  const amount = (field: string, label: string, figure: Figure): Decimal | null => {
    const raw = data[field];
    if (text(raw) === null) return null;
    const value = typeof raw === 'number' ? raw : parseNumberCell(String(raw));
    if (value === null || !Number.isFinite(value)) {
      issues.push(issue(field, 'invalid_amount', `«${text(raw)}» no es un valor en ${label}.`));
      return null;
    }
    const exact = D(String(value));
    const rounded = exact.toDecimalPlaces(2);
    if (!exact.eq(rounded)) cut[figure] = exact.minus(rounded);
    return rounded;
  };
  const nature = parseNature(data.nature);
  if (nature === 'invalid') {
    issues.push(issue('nature', 'invalid_nature', `La naturaleza «${text(data.nature)}» no se reconoce: usa débito o crédito.`));
  }
  return {
    row,
    code: normalizeChartCode(data.account_code),
    name: text(data.account_name),
    previous: amount('previous_balance', 'Saldo anterior', 'previous'),
    debit: amount('debit', 'Débito', 'debit'),
    credit: amount('credit', 'Crédito', 'credit'),
    final: amount('final_balance', 'Saldo final', 'final'),
    nature: nature === 'invalid' ? null : nature,
    tax_id: text(data.third_party_tax_id),
    party: text(data.third_party_name),
    outcome: { action: 'create', issues, account_code: null },
    net: ZERO,
    cut,
  };
}

const chosenIn = (card: OpeningCard, value: string | undefined): boolean =>
  value !== undefined && card.options.some((o) => o.value === value);

export function planOpeningBalance(input: OpeningPlanInput): OpeningPlan {
  const { accounts, decisions, cutoff } = input;
  const all = input.rows.map(parse);
  const cards: OpeningCard[] = [];
  const table_errors: string[] = [];
  const notices: ImportRowIssue[] = [];
  const add: AddCard = (kind, message, options, details = {}, column) => {
    const card: OpeningCard = { kind, impact: 'high', message, options, details, ...(column ? { column } : {}) };
    cards.push(card);
    return card;
  };
  const skip = (p: Parsed, code: string, message: string): void => {
    p.outcome = { ...p.outcome, action: 'skip', issues: [issue(undefined, code, message, 'warning')] };
  };
  const finish = (lines: OpeningLine[] = [], debits = ZERO, credits = ZERO): OpeningPlan => {
    // What is said of the whole table goes on its first row that loads.
    const head = all.find((p) => p.outcome.action !== 'skip') ?? all[0];
    if (head) {
      head.outcome.issues.push(...table_errors.map((m) => issue(undefined, 'opening_table', m)), ...notices);
      if (table_errors.length > 0) head.outcome.action = 'error';
    }
    for (const p of all) {
      if (p.outcome.action === 'create' && p.outcome.issues.some((i) => i.severity === 'error')) p.outcome.action = 'error';
    }
    const open = cards.filter((c) => !chosenIn(c, decisions[importDecisionKey(c.kind, c.column)]));
    return {
      rows: new Map(all.map((p) => [p.row.id, p.outcome])),
      cards,
      pending: open[0] ?? null,
      unanswered: open.map((c) => c.kind),
      table_errors,
      lines,
      debits,
      credits,
      notices: tableNotices(lines, debits, credits, accounts),
    };
  };

  if (input.accounting_excluded) {
    for (const p of all) skip(p, 'excluded_by_decision', 'No se carga: elegiste no cargar las tablas contables de esta importación.');
    return finish();
  }

  // Left out by the person: only the card that says so stays.
  const existing = existingCard(input, cutoff.date);
  if (existing && decisions.opening_exists === OPENING_VALUES.skip) {
    cards.push(existing);
    for (const p of all) skip(p, 'excluded_by_decision', 'No se carga: elegiste conservar los saldos iniciales que ya tienes.');
    return finish();
  }
  const overlap = overlapCard(input);
  if (overlap && decisions.opening_overlap === OPENING_VALUES.skip) {
    cards.push(overlap);
    for (const p of all) skip(p, 'excluded_by_decision', 'No se carga: elegiste no sumar saldos iniciales a los asientos que ya tienes.');
    return finish();
  }

  // They said «Cancelar» and what the card named is gone: what they left out stays out.
  const left = [decisions.opening_exists, decisions.opening_overlap].includes(OPENING_VALUES.skip);
  if (left && all.length > 0 && input.kept_out && all.every((p) => input.kept_out!.has(p.row.id))) {
    for (const p of all) skip(p, 'excluded_by_decision', 'No se carga: quedó por fuera al revisar la importación.');
    return finish();
  }

  if (input.repeated_table) {
    table_errors.push('Esta importación ya trae un balance de apertura para esta contabilidad');
  }
  if (input.not_ready.length > 0) {
    const missing = input.not_ready.map((m) => m.message);
    add('fiscal_not_ready', `Antes de cargar contabilidad: ${missing.join(' ')}`, [], { missing });
  }
  if (cutoff.error) table_errors.push(cutoff.error);
  if (cutoff.card) cards.push(cutoff.card);
  if (existing) cards.push(existing);
  if (overlap) cards.push(overlap);
  for (const draft of input.openings.filter((o) => o.kind === 'legacy' && o.status === 'draft')) {
    notices.push(issue(undefined, 'opening_draft', `Parece que ${draft.entry_number} es un borrador de saldos iniciales (${draft.account_count} cuentas, ${formatDay(draft.entry_date)}): si lo publicas, quedarán dos veces.`, 'warning'));
  }

  const live = excludeRows(all, (input.excluded_rows ?? []).map(parse), skip, notices);
  const columns = balanceColumns(live, decisions, add);
  if (!columns) return finish();
  const signed = applySign(live, columns, accounts, decisions, add, notices);
  if (!signed) return finish();

  // Rows without a balance have nothing to load.
  const empty: Parsed[] = [];
  const withBalance = live.filter((p) => {
    if (!p.net.isZero() || p.outcome.issues.some((i) => i.severity === 'error')) return true;
    skip(p, 'zero_balance', 'Saldo en cero: no se carga.');
    empty.push(p);
    return false;
  });
  const contrary = checkAccounts(withBalance, input);
  if (signed === 'by_nature_column' && contrary.length > 0) {
    // The list is part of the answer: another account on the wrong side asks again.
    const mark = markOf(contrary);
    add('balance_sign', `Revisa el lado de ${contrary.length === 1 ? 'esta cuenta' : `estas ${contrary.length} cuentas`}: ${list(contrary)}`, [
      { value: `sides_ok:${mark}`, label: 'Los lados están bien', description: 'Se cargan como dice la naturaleza de tu archivo.' },
    ], { accounts: contrary.slice(0, 50), count: contrary.length });
  }

  const brought = resultAccounts(withBalance, input, add, skip);
  roundingNotice(brought, columns, accounts, notices);
  const counted = doubleCount(brought, usableEmpty(empty, input), input, add, skip);
  const loading = counted.rows;
  const lines: OpeningLine[] = loading.filter((p) => !p.net.isZero()).map((p) => ({
    row_id: p.row.id,
    account_code: p.code as string,
    account_id: accounts.get(p.code as string)?.id ?? null,
    description: p.name ?? accounts.get(p.code as string)?.name ?? null,
    debit: p.net.isPositive() ? p.net : ZERO,
    credit: p.net.isNegative() ? p.net.neg() : ZERO,
    third_party_tax_id: p.tax_id,
    third_party_name: p.party,
  }));
  lines.push(...counted.lines);
  if (columns.use !== 'debit_credit') {
    for (const p of loading) {
      if (p.net.isZero()) continue;
      p.outcome.issues.push(issue(undefined, OPENING_SIDE_ISSUE, `Se carga al ${SIDE_LABEL[p.net.isNegative() ? 'credit' : 'debit']}: $${formatAmount(p.net.abs())}`, 'warning'));
    }
  }
  if (live.length > 0 && brought.length === 0) table_errors.push('Tu balance no trae ningún saldo para cargar');
  if (!counted.waiting) {
    absentTwice(lines, counted.absent, add);
    plug(lines, input, counted.absent, add, table_errors);
  }
  // With nothing to load, the load never gets to undo the opening it replaces: it is said, not left as if it had.
  const answer = decisions.opening_exists;
  if (!counted.waiting && brought.length > 0 && lines.length === 0 && existing && chosenIn(existing, answer) && answer?.startsWith('replace:')) {
    const own = input.openings.find((o) => o.kind === 'import');
    table_errors.push(`Todo lo que trae este balance ya está registrado: no hay nada que cargar y los saldos de la importación #${own?.run_number ?? ''} seguirían vigentes. Para quitarlos, deshaz esa importación`);
  }
  // Also with a balance that squares: the portfolio and the next opening post against it.
  if (!input.equity.account && !input.not_ready.some((m) => m.code === 'CHART_OF_ACCOUNTS')) table_errors.push(mappingError('Apertura: patrimonio', input.equity.configured_code));
  const { debits, credits } = totals(lines);
  if (debits.gt(ENTRY_TOTAL_MAX) || credits.gt(ENTRY_TOTAL_MAX)) table_errors.push(ENTRY_TOTAL_MAX_MESSAGE);
  notices.push(...submoduleNotices(brought, input));
  return finish(lines, debits, credits);
}

const list = (codes: readonly string[], max = 5): string =>
  `${codes.slice(0, max).join(', ')}${codes.length > max ? ` y ${codes.length - max} más` : ''}`;

export function totals(lines: readonly Pick<OpeningLine, 'debit' | 'credit'>[]): { debits: Decimal; credits: Decimal } {
  return {
    debits: lines.reduce((sum, l) => sum.plus(l.debit), ZERO),
    credits: lines.reduce((sum, l) => sum.plus(l.credit), ZERO),
  };
}

/** What the review shows of the entry before it is posted: its totals and the line Vendix adds. */
function tableNotices(lines: readonly OpeningLine[], debits: Decimal, credits: Decimal, accounts: OpeningPlanInput['accounts']): ImportTableNotice[] {
  if (lines.length === 0) return [];
  const added = lines.find((l) => l.row_id === null && l.description === PLUG_DESCRIPTION);
  return [
    {
      key: IMPORT_TARGET_NOTICES.openingTotals,
      params: { debits: formatAmount(debits), credits: formatAmount(credits), difference: formatAmount(debits.minus(credits).abs()) },
    },
    ...(added
      ? [{
          key: IMPORT_TARGET_NOTICES.openingPlug,
          params: {
            line: added.description ?? PLUG_DESCRIPTION,
            account: [added.account_code, accounts.get(added.account_code)?.name].filter(Boolean).join(' '),
            side: SIDE_LABEL[added.debit.isZero() ? 'credit' : 'debit'],
            amount: formatAmount(added.debit.plus(added.credit)),
          },
        }]
      : []),
  ];
}

// ── Existing openings and entries ───────────────────────────────────────────

function existingCard(input: OpeningPlanInput, cutoff: string): OpeningCard | null {
  const own = input.openings.find((o) => o.kind === 'import');
  const legacy = input.openings.filter((o) => o.kind === 'legacy' && o.status === 'posted');
  const leave = (label: string) => ({ value: OPENING_VALUES.skip, label });
  const card = (message: string, options: ImportDecisionOption[], entries: readonly OpeningFound[]): OpeningCard => ({
    kind: 'opening_exists',
    impact: 'high',
    message,
    options,
    details: {
      accounts: entries.map((e) => e.entry_number),
      entry_ids: entries.map((e) => e.entry_id),
      entry_date: entries[0].entry_date,
      cutoff_date: cutoff,
    },
  });
  if (own) {
    // «Cargar igual» of an earlier import left it beside an older one: whoever
    // replaces sees it and accepts it too.
    const beside = legacy.length > 0 ? `, además de ${list(legacy.map((o) => o.entry_number), 3)}` : '';
    const said = `Ya tienes saldos iniciales al ${formatDay(own.entry_date)} (${own.entry_number})${beside}`;
    if (!own.replaceable) {
      return card(`${said}. Anula el asiento ${own.entry_number} desde Contabilidad → Asientos y vuelve a cargar`, [leave('Cancelar')], [own]);
    }
    return card(said, [
      {
        value: OPENING_VALUES.replace(own.entry_id, legacy.map((o) => o.entry_id)),
        label: 'Reemplazar',
        description: `${legacy.length > 0 ? `${list(legacy.map((o) => o.entry_number), 3)} no se ${legacy.length === 1 ? 'toca: sus' : 'tocan: sus'} saldos y los de este archivo quedarán dos veces. ` : ''}Los saldos de la importación #${own.run_number ?? ''} quedarán deshechos. Si después deshaces esta importación, la entidad quedará sin saldos iniciales: el anterior no se restaura.${input.without_entry ? ` ${input.without_entry}` : ''}`,
      },
      leave('Cancelar'),
    ], [own, ...legacy]);
  }
  if (legacy.length === 0) return null;
  const [first] = legacy;
  const more = legacy.length > 1 ? ` y ${legacy.length - 1} más` : '';
  return card(
    `Parece que ya cargaste saldos iniciales en ${first.entry_number} (${first.account_count} cuentas, ${formatDay(first.entry_date)})${more}. Anula el asiento ${first.entry_number} desde Contabilidad → Asientos y vuelve a cargar`,
    [
      leave('Cancelar'),
      { value: OPENING_VALUES.load_anyway, label: 'Cargar igual', description: 'Entiendo que los saldos iniciales quedarán dos veces.' },
    ],
    legacy,
  );
}

function overlapCard(input: OpeningPlanInput): OpeningCard | null {
  const n = input.overlap_count;
  if (n === 0) return null;
  const to = formatDay(input.cutoff.date);
  return {
    kind: 'opening_overlap',
    impact: 'high',
    message: `Ya hay ${n} ${n === 1 ? 'asiento' : 'asientos'} hasta el ${to}; los saldos iniciales se sumarán a ${n === 1 ? 'él' : 'ellos'}`,
    options: [
      { value: OPENING_VALUES.skip, label: 'Cancelar y revisar' },
      { value: OPENING_VALUES.load_anyway, label: 'Cargar igual', description: 'Los saldos iniciales se suman a lo que ya está contabilizado.' },
    ],
    details: { count: n, until: input.cutoff.date },
  };
}

// ── Rows that never load: totals, memorandum, invalid codes ─────────────────

function excludeRows(all: Parsed[], left_out: readonly Parsed[], skip: (p: Parsed, code: string, message: string) => void, notices: ImportRowIssue[]): Parsed[] {
  const codes = new Set<string>();
  /** Every code that is above another one of the file. */
  const above = new Set<string>();
  for (const { code } of [...all, ...left_out]) {
    if (!code || codes.has(code)) continue;
    codes.add(code);
    for (let n = 1; n < code.length; n += 1) above.add(code.slice(0, n));
  }
  const partyTotals = totalsByParty([...all, ...left_out]);
  let dropped = 0;
  let memorandum = 0;
  const live = all.filter((p) => {
    if (!p.code) {
      const label = text(p.row.data?.account_code) ?? p.name;
      if (label && TOTAL_LABEL.test(label)) {
        dropped += 1;
        skip(p, 'total_row', 'Fila de total: no se carga.');
        return false;
      }
      p.outcome.issues.push(issue('account_code', 'invalid_code', label && text(p.row.data?.account_code)
        ? `El código «${label}» no es una cuenta: usa solo dígitos.`
        : 'Falta el código de la cuenta.'));
      return true;
    }
    p.outcome.account_code = p.code;
    if (above.has(p.code) || partyTotals.has(p)) {
      dropped += 1;
      skip(p, 'total_row', above.has(p.code)
        ? `${p.code} es un total: se cargan sus subcuentas.`
        : `${p.code} es el total de sus terceros: se cargan ellos.`);
      return false;
    }
    if (p.code.startsWith('8') || p.code.startsWith('9')) {
      memorandum += 1;
      skip(p, 'memorandum', `${p.code} es una cuenta de orden (clases 8 y 9): Vendix no la contabiliza.`);
      return false;
    }
    if (p.code.startsWith('0')) {
      p.outcome.issues.push(issue('account_code', 'invalid_code', `El código «${p.code}» no es válido: una cuenta empieza por su clase (1 a 7).`));
    }
    return true;
  });
  if (dropped > 0) {
    notices.push(issue(undefined, 'totals_dropped', dropped === 1 ? '1 fila de total descartada' : `Se descartaron ${dropped} filas de totales`, 'warning'));
  }
  if (memorandum > 0) {
    notices.push(issue(undefined, 'memorandum_excluded', memorandum === 1 ? '1 cuenta de orden (clases 8 y 9) no se carga' : `${memorandum} cuentas de orden (clases 8 y 9) no se cargan`, 'warning'));
  }
  return live;
}

/**
 * «Balance por tercero»: the account once without third party and once per
 * third party, with the same total. Loading both would double the balance and
 * it would still square.
 */
function totalsByParty(all: readonly Parsed[]): Set<Parsed> {
  const byCode = new Map<string, Parsed[]>();
  for (const p of all) {
    if (!p.code) continue;
    const group = byCode.get(p.code);
    if (group) group.push(p);
    else byCode.set(p.code, [p]);
  }
  const out = new Set<Parsed>();
  const figures = ['previous', 'debit', 'credit', 'final'] as const;
  for (const group of byCode.values()) {
    const alone = group.filter((p) => !p.tax_id && !p.party);
    if (alone.length !== 1 || group.length < 2) continue;
    const parties = group.filter((p) => p !== alone[0]);
    const same = figures.every((f) => parties.reduce((sum, p) => sum.plus(p[f] ?? ZERO), ZERO).eq(alone[0][f] ?? ZERO));
    if (same) out.add(alone[0]);
  }
  return out;
}

// ── Which columns are the balance, and on which side ────────────────────────

type AddCard = (kind: OpeningDecisionKind, message: string, options: ImportDecisionOption[], details?: Record<string, unknown>, column?: string) => OpeningCard;

interface Columns {
  use: BalanceColumns;
  /** Previous, movements and final: every account is checked. */
  four: boolean;
}

function balanceColumns(live: readonly Parsed[], decisions: OpeningPlanInput['decisions'], add: AddCard): Columns | null {
  const has = (f: 'previous' | 'debit' | 'credit' | 'final') => live.some((p) => p[f] !== null);
  const movement = has('debit') || has('credit');
  const previous = has('previous');
  const final = has('final');
  if (previous && final && movement) return { use: 'final', four: true };
  if (!movement) {
    if (final) return { use: 'final', four: false };
    if (previous) return { use: 'previous', four: false };
    for (const p of live) p.outcome.issues.push(issue(undefined, 'balance_missing', 'Falta el saldo: elige la columna de saldo, o las de débito y crédito.'));
    return null;
  }
  if (!previous && !final) return { use: 'debit_credit', four: false };
  if (final && live.every((p) => (p.debit ?? ZERO).minus(p.credit ?? ZERO).abs().eq((p.final ?? ZERO).abs()))) {
    return { use: 'debit_credit', four: false };
  }
  const label: Record<BalanceColumns, string> = {
    final: 'Saldo final',
    debit_credit: 'Débito y Crédito',
    previous: 'Saldo anterior',
  };
  const values: BalanceColumns[] = final ? ['final', 'debit_credit'] : ['debit_credit', 'previous'];
  const card = add('balance_columns', '¿Qué columnas son el saldo al corte?', values.map((value) => ({ value, label: label[value] })));
  const chosen = decisions.balance_columns;
  return chosenIn(card, chosen) ? { use: chosen as BalanceColumns, four: false } : null;
}

const natureOf = (p: Parsed, accounts: OpeningPlanInput['accounts']): Side =>
  accounts.get(p.code ?? '')?.nature ?? classTypeNature(p.code ?? '')?.nature ?? 'debit';

const onSide = (amount: Decimal, side: Side): Decimal => (side === 'debit' ? amount : amount.neg());

/** Sets `net` of every row; `null` while the person has to say how to read the sign. */
function applySign(
  live: Parsed[],
  columns: Columns,
  accounts: OpeningPlanInput['accounts'],
  decisions: OpeningPlanInput['decisions'],
  add: AddCard,
  notices: ImportRowIssue[],
): 'read' | 'by_nature_column' | null {
  if (columns.use === 'debit_credit') {
    for (const p of live) {
      const debit = p.debit ?? ZERO;
      const credit = p.credit ?? ZERO;
      if (!debit.isZero() && !credit.isZero()) {
        p.outcome.issues.push(issue('debit', 'both_sides', `${p.code ?? 'La fila'} trae débito y crédito a la vez: deja el saldo en un solo lado.`));
      }
      p.net = debit.minus(credit);
    }
    return 'read';
  }
  const figure = (p: Parsed): Decimal => (columns.use === 'previous' ? p.previous : p.final) ?? ZERO;

  // (c) The file says the side of each balance.
  if (live.some((p) => p.nature !== null)) {
    for (const p of live) {
      const side = p.nature ?? natureOf(p, accounts);
      p.net = onSide(figure(p), side);
      if (columns.four) checkMovement(p, side);
    }
    return 'by_nature_column';
  }

  const net = (convention: SignConvention) => (p: Parsed): Decimal =>
    convention === 'debit_positive' ? figure(p) : onSide(figure(p), natureOf(p, accounts));
  const sideOf = (convention: SignConvention) => (p: Parsed): Side =>
    convention === 'debit_positive' ? 'debit' : natureOf(p, accounts);
  const both: SignConvention[] = ['debit_positive', 'nature'];
  const use = (convention: SignConvention, notice: boolean): 'read' => {
    for (const p of live) {
      p.net = net(convention)(p);
      if (columns.four) checkMovement(p, sideOf(convention)(p));
    }
    if (notice) notices.push(issue(undefined, 'sign_read', `Interpretamos el signo como: ${CONVENTION_LABEL[convention]}`, 'warning'));
    return 'read';
  };
  if (live.every((p) => net('debit_positive')(p).eq(net('nature')(p)))) return use('debit_positive', false);

  // Several columns: the movements of each account tell its sign.
  if (columns.four) {
    const [misfit, misfitNature] = both.map((c) => live.filter((p) => !movementFits(p, sideOf(c)(p))).length);
    if (misfit !== misfitNature) return use(misfit < misfitNature ? 'debit_positive' : 'nature', true);
  }
  const panels = both.map((convention) => {
    const sum = totals(live.map((p) => {
      const value = net(convention)(p);
      return { debit: value.isPositive() ? value : ZERO, credit: value.isNegative() ? value.neg() : ZERO };
    }));
    return { convention, ...sum, difference: sum.debits.minus(sum.credits) };
  });
  const square = panels.filter((p) => p.difference.isZero());
  if (square.length === 1) return use(square[0].convention, true);
  const card = add('balance_sign', '¿Cómo leemos el signo de los saldos?', panels.map((p) => ({
    value: p.convention,
    label: p.convention === 'debit_positive' ? 'Positivo es débito, negativo es crédito' : 'Positivo es el lado normal de cada cuenta',
    description: `Débitos ${formatAmount(p.debits)} · Créditos ${formatAmount(p.credits)} · Diferencia ${formatAmount(p.difference.abs())}`,
  })), {
    panels: panels.map((p) => ({ value: p.convention, debits: p.debits.toFixed(2), credits: p.credits.toFixed(2), difference: p.difference.toFixed(2) })),
  });
  const chosen = decisions.balance_sign;
  return chosenIn(card, chosen) ? use(chosen as SignConvention, false) : null;
}

/** (d) previous ± movements = final, on the side the balance is written. */
function movementFits(p: Parsed, side: Side): boolean {
  const change = (p.debit ?? ZERO).minus(p.credit ?? ZERO);
  return (p.previous ?? ZERO).plus(onSide(change, side)).eq(p.final ?? ZERO);
}

function checkMovement(p: Parsed, side: Side): void {
  if (movementFits(p, side)) return;
  const [plus, minus] = side === 'debit' ? [p.debit, p.credit] : [p.credit, p.debit];
  const [first, second] = side === 'debit' ? [`+ ${formatAmount(plus ?? 0)}`, `− ${formatAmount(minus ?? 0)}`] : [`− ${formatAmount(minus ?? 0)}`, `+ ${formatAmount(plus ?? 0)}`];
  p.outcome.issues.push(issue('final_balance', 'account_does_not_add_up',
    `La cuenta ${p.code} no cuadra: ${formatAmount(p.previous ?? 0)} ${first} ${second} ≠ ${formatAmount(p.final ?? 0)}`));
}

// ── Accounts ────────────────────────────────────────────────────────────────

/** Checks the account of each row; returns the ones on the unusual side. */
function checkAccounts(rows: readonly Parsed[], input: OpeningPlanInput): string[] {
  const { accounts } = input;
  // Without a chart every account is missing: its card already says it.
  const without_chart = input.not_ready.some((m) => m.code === 'CHART_OF_ACCOUNTS');
  const children = new Map<string, string>();
  for (const a of accounts.values()) {
    if (!a.is_active) continue;
    for (let n = 1; n < a.code.length; n += 1) if (!children.has(a.code.slice(0, n))) children.set(a.code.slice(0, n), a.code);
    if (a.parent_code && !children.has(a.parent_code)) children.set(a.parent_code, a.code);
  }
  const contrary = new Set<string>();
  for (const p of rows) {
    const { code, outcome } = p;
    if (partyTaxIdTooLong(p.tax_id)) outcome.issues.push(issue('third_party_tax_id', 'third_party_too_long', `No se puede cargar: ${PARTY_TAX_ID_TOO_LONG}. Corrígelo o deja la celda vacía.`));
    if (!code || without_chart || outcome.issues.some((i) => i.code === 'invalid_code')) continue;
    const account = accounts.get(code);
    const child = children.get(code);
    const fail = (kind: string, message: string) => outcome.issues.push(issue('account_code', kind, message));
    if (!account) {
      fail('account_missing', `${code} no está en tu plan de cuentas. Crear en el PUC: agrégala en la hoja del PUC de esta importación o en Contabilidad → Plan de cuentas. Elegir cuenta: escribe otro código en esta celda.`);
      continue;
    }
    if (!account.is_active) fail('account_inactive', `La cuenta ${code} está inactiva: reactívala en Contabilidad → Plan de cuentas o elige otra.`);
    else if (child && code.length >= 6) fail('account_has_children', `${code} tiene auxiliares (${child}…): carga el saldo en ellos`);
    else if (!account.accepts_entries) fail('account_not_postable', `La cuenta ${code} no acepta movimiento`);
    if (!p.net.isZero() && (p.net.isPositive() ? 'debit' : 'credit') !== account.nature) {
      contrary.add(code);
      outcome.issues.push(issue('account_code', 'contrary_side', `Revisa el lado: ${code} suele tener saldo ${SIDE_LABEL[account.nature]}`, 'warning'));
    }
  }
  return [...contrary].sort();
}

// ── Result accounts (classes 4–7) ───────────────────────────────────────────

const isResult = (p: Parsed): boolean => p.code !== null && /^[4-7]/.test(p.code);

function resultAccounts(
  rows: Parsed[],
  input: OpeningPlanInput,
  add: AddCard,
  skip: (p: Parsed, code: string, message: string) => void,
): Parsed[] {
  const coded = rows.filter((p) => p.code !== null);
  const result = coded.filter((p) => isResult(p) && !p.net.isZero());
  if (result.length === 0) return coded;
  const total = result.reduce((sum, p) => sum.plus(p.net.abs()), ZERO);
  const net = result.reduce((sum, p) => sum.minus(p.net), ZERO);
  const december = input.cutoff.date.endsWith('-12-31');
  const as_is = december
    ? { value: OPENING_VALUES.load_december, label: 'Cargarlas tal cual', description: 'Entiendo que el estado de resultados de diciembre mostrará estos valores.' }
    : { value: OPENING_VALUES.load, label: 'Cargarlas tal cual', description: 'Recomendada a mitad de año: el estado de resultados del año queda completo y el de ese mes acumula desde enero hasta el corte.' };
  const fix = { value: OPENING_VALUES.fix, label: 'Corregir el archivo', description: `Sube el balance ya cerrado, con el resultado en el patrimonio (36 o 37).${december ? ' Recomendada con corte al 31 de diciembre.' : ''}` };
  const exclude = {
    value: OPENING_VALUES.exclude,
    label: 'Excluirlas',
    description: net.isZero() ? 'No se cargan.' : `No se cargan y el balance queda descuadrado por $${formatAmount(net.abs())}.`,
  };
  const card = add(
    'result_accounts',
    `Tu balance trae cuentas de resultado por $${formatAmount(total)} (neto: ${net.isNegative() ? 'pérdida' : 'utilidad'} $${formatAmount(net.abs())})`,
    december ? [fix, as_is, exclude] : [as_is, fix, exclude],
    { total: total.toFixed(2), net: net.toFixed(2), rows: result.length },
  );
  const chosen = chosenIn(card, input.decisions.result_accounts) ? input.decisions.result_accounts : null;
  if (chosen === OPENING_VALUES.fix) {
    for (const p of result) p.outcome.issues.push(issue('account_code', 'result_account', `${p.code} es una cuenta de resultado: sube la versión corregida, con el resultado en el patrimonio.`));
  }
  if (chosen !== OPENING_VALUES.exclude) return coded;
  for (const p of result) skip(p, 'excluded_by_decision', 'No se carga: elegiste excluir las cuentas de resultado.');
  return coded.filter((p) => !result.includes(p));
}

// ── What the stock and the portfolio already recorded (§6.4) ────────────────

const partyKey = (tax_id: string | null): string | null => partyTaxId(tax_id).digits || null;

/** `120.000.000`, and its side when it is not the debit. */
const signed = (net: Decimal): string => (net.isZero() ? '0' : `${formatAmount(net.abs())}${net.isNegative() ? ' cr' : ' db'}`);

/** «1435 → 143505: archivo 120 · ya registrado 120 → se excluye». */
function leafText({ code, from, file, recorded, loads }: ComparedLeaf): string {
  const others = from.filter((c) => c !== code);
  return `${others.length > 0 ? `${others.join(', ')} → ` : ''}${code}: archivo ${signed(file)} · ya registrado ${signed(recorded)} → ${loads.isZero() ? 'se excluye' : `se carga ${signed(loads)}`}`;
}

const DOUBLE_COUNT = 'opening_double_count';
/** Column of the card that asks for one account, and of the one about the sides. */
export const doubleCountColumn = (code: string): string => `account:${code}`;
const SIDES_COLUMN = 'sides';
/** …and of the one about accounts the person said are not in the file, when nothing else would warn. */
const ABSENT_COLUMN = 'absent';

interface Counted {
  rows: Parsed[];
  /** What comes out of a leaf without a row of its own for that third party. */
  lines: OpeningLine[];
  /** Recorded accounts the person said the file does not bring. */
  absent: AbsentAccount[];
  /** An account still waits for its answer: what the entry carries is not known yet. */
  waiting: boolean;
}

/** Rows at zero whose account could take what is recorded out of it. */
function usableEmpty(rows: readonly Parsed[], input: OpeningPlanInput): Parsed[] {
  if (!input.recorded?.length) return [];
  const probes = rows.filter((p) => p.code !== null && !isResult(p)).map((p) => ({ row: p, probe: { ...p, outcome: { ...p.outcome, issues: [] as ImportRowIssue[] } } }));
  checkAccounts(probes.map((p) => p.probe), input);
  return probes.filter((p) => p.probe.outcome.issues.length === 0).map((p) => p.row);
}

/** What each kind of entry is called in the card. */
const RECORDED_NAMES = [['stock', 'inventario'], ['portfolio', 'cartera'], ['advances', 'saldos a favor de clientes'], ['layaway', 'planes separe']] as const satisfies readonly (readonly [RecordedSource, string])[];

/** «inventario, cartera y planes separe» */
function recordedNames(recorded: readonly RecordedAmount[]): string {
  const names = RECORDED_NAMES.filter(([source]) => recorded.some((r) => r.source === source)).map(([, name]) => name);
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} y ${names[names.length - 1]}`;
}

/**
 * The balance came after the entries of the initial stock, of the opening
 * portfolio, of the customer balances or of the layaway plans: loading it whole counts them twice. «Descontar» loads only what
 * is missing in each leaf, so every subtree ends as the file says.
 */
function doubleCount(rows: Parsed[], empty: readonly Parsed[], input: OpeningPlanInput, add: AddCard, skip: (p: Parsed, code: string, message: string) => void): Counted {
  const recorded = (input.recorded ?? []).filter((r) => !r.net.isZero());
  if (recorded.length === 0 || rows.length === 0) return { rows, lines: [], absent: [], waiting: false };
  const { accounts, decisions } = input;
  const of = new Map(rows.map((p) => [p, { code: p.code as string, net: p.net, third_party_tax_id: p.tax_id, parsed: p }]));
  const balance: (BalanceRow & { parsed: Parsed })[] = [...of.values()];
  const attributed = attributeRecorded(
    recorded,
    balance.map((r) => r.code),
    (code) => accounts.get(code)?.parent_code,
    (code) => decisions[importDecisionKey(DOUBLE_COUNT, doubleCountColumn(code))],
    empty.map((p) => p.code as string),
  );
  const leaves = compareLeaves(attributed, balance);
  const what = recordedNames(recorded);
  const shown = leaves.slice(0, 5).map(leafText);
  if (leaves.length > shown.length) shown.push(`y ${leaves.length - shown.length} cuentas más`);
  // Recorded after the cut-off: between the two dates the books have the balance without them (PERLA-CARTERA N3).
  const last = recorded.reduce((max, r) => (r.until && r.until > max ? r.until : max), '');
  const later = last > input.cutoff.date
    ? `Hay ${recordedNames(recorded.filter((r) => r.until && r.until > input.cutoff.date))} con asiento posterior al corte (${formatDay(input.cutoff.date)}): si descuentas, tus reportes coinciden con tu balance desde el ${formatDay(last)}; entre las dos fechas mostrarán de menos`
    : null;
  const card = add(DOUBLE_COUNT, `Ya registraste ${what} con asiento: el balance completo los contaría dos veces${later ? `. ${later}` : ''}`, [
    {
      value: OPENING_VALUES.discount,
      label: 'Descontar lo ya registrado',
      description: `Recomendada. Cada cuenta carga lo que trae el archivo menos lo ya registrado${shown.length > 0 ? `. ${shown.join('; ')}` : ''}.`,
    },
    { value: OPENING_VALUES.load_anyway, label: 'Cargar igual', description: recorded.some((r) => r.source === 'advances' || r.source === 'layaway') ? `Entiendo que ${what} quedarán dos veces.` : 'Entiendo que inventario y cartera quedarán dos veces.' },
  ], {
    accounts: attributed.map((a) => a.code),
    count: attributed.length,
    ...(later ? { matches_from: last } : {}),
    sources: RECORDED_NAMES.flatMap(([source]) => (recorded.some((r) => r.source === source) ? [source] : [])),
    leaves: leaves.slice(0, 50).map((l) => ({ code: l.code, file: l.file.toFixed(2), recorded: l.recorded.toFixed(2), loads: l.loads.toFixed(2), from: l.from })),
  });
  const chosen = chosenIn(card, decisions[DOUBLE_COUNT]) ? decisions[DOUBLE_COUNT] : null;
  if (chosen === OPENING_VALUES.load_anyway) return { rows, lines: [], absent: [], waiting: false };

  for (const account of attributed) {
    if (account.how !== 'asks' && account.how !== 'chosen' && account.how !== 'absent') continue;
    const options = [
      ...account.options.map((code) => ({ value: code, label: [code, accounts.get(code)?.name].filter(Boolean).join(' ') })),
      { value: NOT_IN_FILE, label: 'No está en el archivo' },
    ];
    const group = groupInFile(account, attributed, balance);
    // None hangs from it: the ones offered are its sisters, which the person has to recognise.
    const sisters = group && !account.options.some((code) => isBelow(code, account.code, (c) => accounts.get(c)?.parent_code));
    add(DOUBLE_COUNT, `¿En qué subcuenta del archivo está esto? · ${account.code} ${account.name} ${formatAmount(account.net.abs())}${sisters ? `. Tu archivo no trae ${account.code}, pero ${groupText(group, account.net)}: si es lo mismo, elígela para no contarlo dos veces` : ''}`, options, {
      account_code: account.code,
      amount: account.net.toFixed(2),
      ...(group ? { group: group.code, in_group: group.net.toFixed(2) } : {}),
      subtree_options: options.map(({ value, label }) => ({ key: value, label })),
    }, doubleCountColumn(account.code));
  }
  if (chosen === null) return { rows, lines: [], absent: [], waiting: false };

  const contrary = leaves.filter((l) => l.contrary);
  if (contrary.length > 0) {
    const said = contrary.slice(0, 5).map((l) => `${l.code} carga ${formatAmount(l.loads.abs())} al ${SIDE_LABEL[l.loads.isNegative() ? 'credit' : 'debit']}`);
    add(DOUBLE_COUNT, `Ya registraste más de lo que trae el balance: ${said.join(', ')}${contrary.length > said.length ? ` y ${contrary.length - said.length} más` : ''}`, [
      { value: OPENING_VALUES.sides_ok(contrary.map((l) => `${l.code}:${l.loads.toFixed(2)}`)), label: 'Los lados están bien', description: 'Cada cuenta queda con el saldo que dice tu archivo.' },
    ], { accounts: contrary.slice(0, 50).map((l) => l.code), count: contrary.length }, SIDES_COLUMN);
  }

  const taken = discountRecorded(balance, attributed, recorded, partyKey);
  const lines: OpeningLine[] = taken.lines.map((l) => ({
    row_id: null,
    account_code: l.code,
    account_id: accounts.get(l.code)?.id ?? null,
    description: 'Ya registrado',
    debit: l.net.isPositive() ? l.net : ZERO,
    credit: l.net.isNegative() ? l.net.neg() : ZERO,
    third_party_tax_id: l.third_party_tax_id,
    third_party_name: l.third_party_name,
  }));
  // The file says zero: what is recorded comes out with a line of its own.
  for (const { code, recorded: already, file } of leaves) {
    const head = file.isZero() && !rows.some((p) => p.code === code) ? empty.find((p) => p.code === code) : undefined;
    if (head) skip(head, 'already_recorded', `El archivo trae 0 y ya hay ${signed(already)} registrados: se descuentan para que la cuenta quede en 0.`);
  }
  const kept: Parsed[] = [];
  const emptied: Parsed[] = [];
  for (const { row, net } of taken.rows) {
    const p = row.parsed;
    if (net.eq(p.net)) kept.push(p);
    else if (net.isZero() && !p.outcome.issues.some((i) => i.severity === 'error')) emptied.push(p);
    else {
      p.outcome.issues.push(issue(undefined, 'already_recorded', `El archivo trae ${signed(p.net)} y ya hay ${signed(p.net.minus(net))} registrados: se carga ${signed(net)}.`, 'warning'));
      p.net = net;
      kept.push(p);
    }
  }
  // Lines of its own with no row left to carry them: one stays, at zero.
  if (kept.length === 0 && lines.length > 0 && emptied.length > 0) {
    const head = emptied.shift() as Parsed;
    head.net = ZERO;
    kept.push(head);
  }
  for (const p of emptied) skip(p, 'already_recorded', `Ya está registrado (${signed(p.net)}): no se vuelve a cargar.`);
  const absent = attributed.filter((a) => a.how === 'absent').map((a) => ({ ...a, group: groupInFile(a, attributed, balance) }));
  return { rows: kept, lines, absent, waiting: attributed.some((a) => a.how === 'asks') };
}

/** What the file still loads in the account of 4 digits of a recorded one. */
interface GroupInFile {
  code: string;
  leaves: string[];
  net: Decimal;
  /** Part of what the file brings there was already recorded, so it does not load. */
  partly: boolean;
}
type AbsentAccount = RecordedAccount & { group: GroupInFile | null };

/** What the other recorded accounts already take out of the file does not load, so it is not twice. */
function groupInFile({ code }: RecordedAccount, attributed: readonly RecordedAccount[], balance: readonly BalanceRow[]): GroupInFile | null {
  const taken = new Map(compareLeaves(attributed.filter((a) => a.code !== code), balance).map((l) => [l.code, l]));
  const own = balance.filter((r) => !taken.has(r.code)).map((r) => ({ code: r.code, net: r.net }));
  // One recorded for more than the file brings only takes out the rest.
  for (const l of taken.values()) if (!l.contrary && !l.file.isZero()) own.push({ code: l.code, net: l.loads });
  const loads = own.filter((r) => !r.net.isZero() && sameGroup(r.code, code));
  if (loads.length === 0) return null;
  return {
    code: code.slice(0, ACCOUNT_GROUP_DIGITS),
    leaves: [...new Set(loads.map((r) => r.code))].sort(),
    net: loads.reduce((sum, r) => sum.plus(r.net), ZERO),
    partly: loads.some((r) => taken.has(r.code)),
  };
}

/** «trae $120 en 143501, de la misma cuenta 1435», and whether it is on the other side of what is recorded. */
const groupText = (group: GroupInFile, recorded: Decimal): string =>
  `${group.partly ? 'todavía carga' : 'trae'} $${formatAmount(group.net.abs())} en ${list(group.leaves, 3)}, de la misma cuenta ${group.code}${group.net.times(recorded).lt(0) ? ', al lado contrario de lo registrado' : ''}`;

/** What the file does bring in the group of an account said to be missing. */
const twiceText = (a: AbsentAccount, before: string): string[] =>
  a.group ? [`Dijiste que ${a.code} no está en tu archivo, pero ${groupText(a.group, a.net)}: si es lo mismo, quedará dos veces. Cambia esa respuesta antes de ${before}`] : [];

/**
 * The accounts said to be missing make up for each other, so the balance
 * squares and the card of the difference, which would say it, never shows.
 */
function absentTwice(lines: readonly OpeningLine[], absent: readonly AbsentAccount[], add: AddCard): void {
  const twice = absent.filter((a) => a.group);
  const { debits, credits } = totals(lines);
  if (twice.length === 0 || !debits.eq(credits)) return;
  add(DOUBLE_COUNT, twice.flatMap((a) => twiceText(a, 'cargar')).join('. '), [
    {
      value: OPENING_VALUES.absent_ok(twice.map((a) => `${a.code}:${a.net.toFixed(2)}:${a.group?.net.toFixed(2)}`)),
      label: 'No es lo mismo: cargar así',
      description: 'Entiendo que se suma a lo ya registrado.',
    },
  ], { accounts: twice.slice(0, 50).map((a) => a.code), count: twice.length }, ABSENT_COLUMN);
}

/**
 * «Al no descontar 1435 (120.000.000, que no está en el archivo) el balance
 * queda descuadrado por…». What the file does bring in that group goes first:
 * squared against equity, it stays twice (PERLA-CARTERA N2).
 */
function absentText(absent: readonly AbsentAccount[], amount: Decimal): string {
  const portfolio = absent.filter((a) => !a.sources.has('stock'));
  const stock = absent.filter((a) => a.sources.has('stock'));
  return [
    ...absent.flatMap((a) => twiceText(a, 'cuadrar')),
    ...portfolio.map((a) => `${a.code} no está en tu archivo: ya tiene $${formatAmount(a.net.abs())} de ${[...(a.sources.has('portfolio') ? ['la cartera'] : []), ...(a.sources.has('advances') ? ['los saldos a favor de clientes'] : []), ...(a.sources.has('layaway') ? ['los planes separe'] : [])].join(' y ')}`),
    `Al no descontar ${(stock.length > 0 ? stock : portfolio).map((a) => `${a.code} (${formatAmount(a.net.abs())}, que no está en el archivo)`).join(' ni ')} el balance queda descuadrado por ${formatAmount(amount)}`,
  ].join('. ');
}

// ── Cents ───────────────────────────────────────────────────────────────────

/** Vendix keeps two decimals. It is said only when rounding moves the difference of the balance. */
function roundingNotice(rows: readonly Parsed[], columns: Columns, accounts: OpeningPlanInput['accounts'], notices: ImportRowIssue[]): void {
  let rounded = 0;
  let moved = ZERO;
  for (const p of rows) {
    const cut = columns.use === 'debit_credit'
      ? (p.cut.debit ?? ZERO).minus(p.cut.credit ?? ZERO)
      : p.cut[columns.use] ?? ZERO;
    const touched = columns.use === 'debit_credit' ? p.cut.debit || p.cut.credit : p.cut[columns.use];
    if (!touched) continue;
    rounded += 1;
    if (columns.use === 'debit_credit') moved = moved.plus(cut);
    else {
      const figure = (columns.use === 'previous' ? p.previous : p.final) ?? ZERO;
      // The side the figure was read on; one that rounds to zero goes to its own.
      const flips = figure.isZero() ? natureOf(p, accounts) === 'credit' : figure.isNegative() !== p.net.isNegative();
      moved = moved.plus(flips ? cut.neg() : cut);
    }
  }
  if (moved.isZero()) return;
  notices.push(issue(undefined, 'amounts_rounded', `Redondeamos a dos decimales ${rounded === 1 ? '1 saldo' : `${rounded} saldos`} de tu archivo: eso mueve la diferencia del balance en $${moved.abs().toFixed().replace('.', ',')}`, 'warning'));
}

/** §6.4: the key does not reach an account that takes entries. Never the suspense account. */
export const mappingError = (label: string, configured_code: string | null): string =>
  `La cuenta de ${label} apunta a ${configured_code ?? 'ninguna cuenta'}, que no acepta movimiento: elige una subcuenta en Contabilidad → Mapeo de cuentas`;

// ── Balance (D16) ───────────────────────────────────────────────────────────

export const PLUG_DESCRIPTION = 'Cuadre de apertura';

/** Exact, no tolerance. Adds the line the person confirmed. */
function plug(lines: OpeningLine[], input: OpeningPlanInput, absent: readonly AbsentAccount[], add: AddCard, table_errors: string[]): void {
  const { debits, credits } = totals(lines);
  const difference = debits.minus(credits);
  if (difference.isZero()) return;
  const side: Side = difference.isNegative() ? 'debit' : 'credit';
  const amount = difference.abs();
  const said = absent.length > 0
    ? absentText(absent, amount)
    : `El balance no cuadra: le faltan $${formatAmount(amount)} al ${SIDE_LABEL[side]}`;
  const { account } = input.equity;
  if (!account) {
    table_errors.push(said);
    return;
  }
  const others = [...input.accounts.values()]
    .filter((a) => a.account_type === 'equity' && a.accepts_entries && a.is_active && a.code !== account.code)
    .sort((a, b) => a.code.localeCompare(b.code));
  const card = add('opening_plug', said, [
    {
      value: OPENING_VALUES.plug(account.code, amount, side),
      label: `Cuadrar contra Apertura: patrimonio (${account.code})`,
      description: `Agrega la línea «${PLUG_DESCRIPTION}» por $${formatAmount(amount)} al ${SIDE_LABEL[side]}.`,
    },
    ...others.map((a) => ({ value: OPENING_VALUES.plug(a.code, amount, side), label: `Cuadrar contra ${a.code} ${a.name}` })),
    { value: OPENING_VALUES.fix, label: 'Corregir el archivo', description: 'Sube la versión corregida.' },
  ], {
    debits: debits.toFixed(2),
    credits: credits.toFixed(2),
    difference: amount.toFixed(2),
    missing_side: side,
    account_code: account.code,
    line: PLUG_DESCRIPTION,
  });
  const chosen = input.decisions.opening_plug;
  if (!chosenIn(card, chosen)) return;
  if (chosen === OPENING_VALUES.fix) {
    table_errors.push(said);
    return;
  }
  const code = (chosen as string).split(':')[1];
  lines.push({
    row_id: null,
    account_code: code,
    account_id: input.accounts.get(code)?.id ?? null,
    description: PLUG_DESCRIPTION,
    debit: side === 'debit' ? amount : ZERO,
    credit: side === 'credit' ? amount : ZERO,
    third_party_tax_id: null,
    third_party_name: null,
  });
}

// ── Notices about the other modules (they never block) ──────────────────────

function submoduleNotices(rows: readonly Parsed[], input: OpeningPlanInput): ImportRowIssue[] {
  const out: ImportRowIssue[] = [];
  const about = (prefixes: readonly string[]) => {
    const own = rows.filter((p) => !p.net.isZero() && prefixes.some((x) => p.code?.startsWith(x)));
    return own.length === 0 ? null : {
      sum: `$${formatAmount(own.reduce((s, p) => s.plus(p.net), ZERO).abs())}`,
      codes: [...new Set(own.map((p) => p.code as string))],
    };
  };
  const say = (code: string, message: string) => out.push(issue(undefined, code, message, 'warning'));
  const stock = about([INVENTORY]);
  if (stock && !input.has.stock) say('no_stock', `El balance trae inventario (${list(stock.codes, 3)} · ${stock.sum}) pero no cargas stock: Inventario quedará en 0 y no cuadrará con contabilidad`);
  const receivables = about([RECEIVABLES]);
  if (receivables && !input.has.receivables) say('no_receivables', `Cartera de clientes no tendrá documentos para cobrar esos ${receivables.sum}`);
  const payables = about([PAYABLES]);
  if (payables && !input.has.payables) say('no_payables', `Cartera de proveedores no tendrá documentos para pagar esos ${payables.sum}`);
  const assets = about([FIXED_ASSETS]);
  if (assets) say('no_fixed_assets', `El balance trae activos fijos (${assets.sum}): no se crean los activos ni su depreciación`);
  const banks = [...new Set(rows.filter((p) => !p.net.isZero() && input.accounts.get(p.code ?? '')?.bank_linked).map((p) => p.code as string))];
  if (banks.length > 0) say('no_bank_movements', `${list(banks, 3)} está ligada a una cuenta bancaria: el saldo no crea movimientos bancarios ni conciliación`);
  const payroll = about(PAYROLL);
  if (payroll) say('no_payroll', `El balance trae obligaciones laborales (${payroll.sum}): no se crean en Nómina`);
  return out;
}

