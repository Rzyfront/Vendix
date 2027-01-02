import type { ImportTargetKey } from '../../contracts/imports-contract';

/**
 * Report that compares a migration with the previous system
 * (odd/tasks/importador-universal.md §18.2, S26b; u6-13).
 *
 * Como dueño que cambió de sistema, quiero ver los totales de mi sistema
 * anterior al lado de los de Vendix, para saber qué falta y por qué antes de
 * apagar el otro.
 */

/**
 * Lines of the report. The ones of the books carry their year:
 * `journal_debit:2025`; `none` without a date and `all` for a total of the
 * file that adds several years.
 */
export const RECONCILIATION_BASES = [
  'products',
  'inventory_units',
  'inventory_value',
  'customers',
  'receivables',
  'payables',
  'wallets',
  'layaway',
  'opening_debit',
  'opening_credit',
  'journal_debit',
  'journal_credit',
] as const;
export type ReconciliationBase = (typeof RECONCILIATION_BASES)[number];
export type ReconciliationLineKey = ReconciliationBase | `journal_debit:${string}` | `journal_credit:${string}`;

/** Counted from the rows of the files, on both sides: nothing to compare without a total. */
export const COUNT_BASES: readonly ReconciliationBase[] = ['products', 'customers'];
const UNIT_BASES: readonly ReconciliationBase[] = [...COUNT_BASES, 'inventory_units'];

/** Whose module each line is: the viewer needs to read it. */
export const RECONCILIATION_TARGETS: Readonly<Record<ReconciliationBase, readonly ImportTargetKey[]>> = {
  products: ['products'],
  inventory_units: ['products', 'inventory_adjustments', 'org_inventory_adjustments', 'inventory_batches'],
  inventory_value: ['products', 'inventory_adjustments', 'org_inventory_adjustments', 'inventory_batches'],
  customers: ['customers'],
  receivables: ['receivables_opening'],
  payables: ['payables_opening'],
  wallets: ['wallets_opening'],
  layaway: ['layaway_opening'],
  opening_debit: ['opening_balances'],
  opening_credit: ['opening_balances'],
  journal_debit: ['journal_entries'],
  journal_credit: ['journal_entries'],
};

export const baseOf = (key: string): ReconciliationBase => key.split(':')[0] as ReconciliationBase;
export const yearOf = (key: string): string | null => key.split(':')[1] ?? null;
export const isMoneyLine = (key: string): boolean => !UNIT_BASES.includes(baseOf(key));
export const isCountLine = (key: string): boolean => COUNT_BASES.includes(baseOf(key));

export const RECONCILIATION_LINE_RE = /^(products|inventory_units|inventory_value|customers|receivables|payables|wallets|layaway|opening_debit|opening_credit|(journal_debit|journal_credit):(\d{4}|none|all))$/;

/** One line of one table, kept when the load ends. Decimal texts. */
export interface StoredLine {
  /**
   * What its rows add up to in the file; `null` when they do not say it: a
   * trial balance with its balances, rows without a cost, no row that could be read.
   */
  file: string | null;
  /** Rows whose figure could not be read: `file` is short of them. */
  unread: number;
  /** What the load left in Vendix, in the units of the file. */
  vendix: string;
  /** Rows with a quantity and no cost: nothing to read, and nothing to correct. */
  silent?: number;
  /** Of them, the ones whose stock was already the same: `vendix` does not have what they are worth. */
  unvalued?: number;
  /** What Vendix has over the file for keeping the cost per gram with two decimals. */
  rounding?: string;
  /** Rows worth a part of a cent: Vendix rounds each one and the previous system may have rounded only its total. */
  inexact?: number;
}

export interface StoredReconciliationTable {
  table_id: string;
  source_id: number;
  table_key: string;
  sha256: string;
  /** The table of the whole file, when this one is a part Vendix made of it: `printed` is of all of them. */
  whole?: string;
  target_key: ImportTargetKey;
  /** Rows of another import, loaded again: what the file brought is counted there. */
  retry: boolean;
  lines: Record<string, StoredLine>;
  /** The «Total» row of the file, already by line. */
  printed: Record<string, string>;
}

/** `import_runs.reconciliation`. */
export interface StoredReconciliation {
  tables: StoredReconciliationTable[];
  /** There was no secret to make fingerprints with: its records are not known in other files. */
  unkeyed?: true;
}

/** A total the person wrote, and the imports it was written for: put with others, it is still only of those. */
export interface DeclaredTotal {
  amount: string;
  by: number;
  at: string;
  runs: number[];
}

/** `import_migrations.source_totals`, by line. */
export type DeclaredTotals = Record<string, DeclaredTotal[]>;

/** Rows of the group that did not get to Vendix, by line and reason. */
export interface MissingGroup {
  line: string;
  outcome: string;
  code: string | null;
  rows: number;
  amount: string;
}

/** Figures of the rows an import loaded again, as the import they come from had them. */
export interface RetriedFigures {
  line: string;
  amount: string;
  unread: number;
}

/** `match` · «Cuadra»; `review` · «Revisar»; `no_data` · «Sin dato para comparar». */
export type ReconciliationStatus = 'match' | 'review' | 'no_data';
/** Where the figure of the previous system comes from; `rows`: only the sum of the rows of the file. */
export type ReconciliationOrigin = 'person' | 'file_total' | 'file_rows';

export interface ReconciliationReason {
  outcome: string;
  code: string | null;
  rows: number;
  amount: string;
  amount_text: string;
  text: string;
}

/** The texts are the ones the screen, the PDF and the workbook show: written once. */
export interface ReconciliationLineView {
  key: string;
  label: string;
  money: boolean;
  origin: string | null;
  origin_text: string;
  origin_from: ReconciliationOrigin | null;
  vendix: string;
  vendix_text: string;
  /** Vendix minus the previous system. */
  difference: string | null;
  difference_text: string | null;
  status: ReconciliationStatus;
  status_text: string;
  /** What is missing and why, in one line. */
  headline: string | null;
  reasons: ReconciliationReason[];
  missing_rows: number;
  notes: string[];
}

export interface ReconciliationImport {
  public_id: string;
  number: number;
  file_names: string[];
  received: number;
  outcomes: Record<string, number>;
  /** Its rows that failed can still be corrected: whoever asks made it and its preview is there. */
  can_fix: boolean;
  tables: { label: string; file_name: string; locator: string; received: number | null; outcomes: Record<string, number> | null }[];
}

/** Data kept only to be consulted. */
export interface ReconciliationConsult {
  import_number: number;
  label: string;
  file_name: string;
  rows: number;
  reason: string;
}

export interface ReconciliationView {
  public_id: string;
  number: number;
  /** Whoever loaded it: the only one who writes totals or groups. */
  can_edit: boolean;
  status: ReconciliationStatus;
  subtitle: string;
  lines: ReconciliationLineView[];
  imports: ReconciliationImport[];
  consult: ReconciliationConsult[];
  /** Of them, what the business has in the file and is still missing here: the modules with figures the importer did not load. */
  not_loaded: string[];
  notices: string[];
}

/** Rows for the PDF and the workbook, and the lines that do not have all of theirs. */
export interface ReconciliationMissing {
  rows: readonly ReconciliationMissingRow[];
  total: number;
  cut: readonly { label: string; shown: number; total: number }[];
}

/** A row that did not get to Vendix, with where it is in the file. */
export interface ReconciliationMissingRow {
  line: string;
  line_label: string;
  import_public_id: string;
  import_number: number;
  file_name: string;
  locator: string;
  row_number: number;
  /** Number of the invoice, the voucher or the product; `null` once the preview is purged and nobody may say it. */
  document: string | null;
  amount: string | null;
  amount_text: string | null;
  /** Result of the row: only `error` can be corrected and loaded again. */
  outcome: string;
  reason: string;
}

export interface ReconciliationCandidate {
  public_id: string;
  number: number;
  file_names: string[];
  /** Its retries and the other parts of its file: they come and go with it. */
  with: number[];
  date: string;
  /** Why its totals are not in the report; `null`, they are. */
  state: string | null;
  included: boolean;
}

export interface ReconciliationFile {
  buffer: Buffer;
  filename: string;
}

/** Who issues the file and when, in the time of the store. */
export interface ReconciliationIssue {
  store: string;
  tz: string;
  at: Date;
}
