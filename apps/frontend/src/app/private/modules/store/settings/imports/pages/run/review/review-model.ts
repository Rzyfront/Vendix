import { IMPORT_TARGET_LABELS } from '../../../constants/copy/common';
import {
  IMPORT_REVIEW_COPY,
  IMPORT_UNSUPPORTED_LABELS,
  type ImportDecisionText,
  importAutoEntriesAnswer,
  importDecisionText,
  importIsMeasureDecision,
} from '../../../constants/copy/review';
import type {
  ImportExistingChoiceCounts,
  ImportExistingCounts,
  ImportExistingGroup,
  ImportMissingPermission,
  ImportReviewColumns,
  ImportReviewTable,
  ImportReviewView,
  ImportRowsQuery,
} from '../../../services/review.api';
import type { ImportDecisionView, ImportSourceView } from '../../../../../../../../shared/constants/imports-contract';

/** What the screen derives from the server view (ODD §14.4, §18.4). No state and no requests. */

export type ImportRowFilter =
  | 'all'
  | 'error'
  | 'warning'
  | 'repeated'
  | 'create'
  | 'update'
  | 'existing'
  | 'possible'
  | 'other_store'
  | 'excluded';

export interface ImportFilterPill {
  id: ImportRowFilter;
  label: string;
  count: number;
}

const FILTER_QUERIES: Readonly<Record<ImportRowFilter, ImportRowsQuery>> = {
  all: {},
  error: { action: 'error' },
  // A repeated row also arrives as a warning: it has its own filters.
  warning: { status: 'warning', match: 'none' },
  repeated: { repeated: true },
  create: { action: 'create' },
  update: { action: 'update' },
  existing: { match: 'existing' },
  possible: { match: 'possible' },
  other_store: { match: 'other_store' },
  excluded: { status: 'excluded' },
};

/** «Con dudas» of a document are the rows read with doubt; of a sheet, the ones with a warning. */
export const importFilterQuery = (filter: ImportRowFilter, table?: ImportReviewTable | null): ImportRowsQuery =>
  filter === 'warning' && importDoubtfulRows(table) > 0 ? { doubtful: true } : FILTER_QUERIES[filter];

const importDoubtfulRows = (table?: ImportReviewTable | null): number => table?.document_check?.doubtful_rows ?? 0;

/** Accounting sheets that stay in consultation-only until the next delivery (QUI-1471 B1). */
const ACCOUNTING_DEFERRED_KINDS: ReadonlySet<string> = new Set([
  'expenses',
  'receivables_opening',
  'payables_opening',
  'chart_of_accounts',
  'opening_balances',
  'journal_entries',
]);

export const isAccountingDeferredTable = (table: Pick<ImportReviewTable, 'deferred_kind'>): boolean =>
  !!table.deferred_kind && ACCOUNTING_DEFERRED_KINDS.has(table.deferred_kind);

/** Recognized, but it does not load: totals, hidden, deferred, unsupported or left out by the person. */
export const importTableStaysOut = (table: ImportReviewTable): boolean =>
  !!table.left_out || !!table.ignored_reason || !!table.deferred_kind || !!table.unsupported_kind;

/** Kept to be consulted in the archive; a hidden sheet is not something the person chose to keep. */
export const importTableArchived = (table: ImportReviewTable): boolean =>
  table.destination === 'archive' && table.unsupported_kind !== 'hidden_sheet' && !table.ignored_reason && !table.left_out;

/** Rows the file brings in a table, also when none was staged. */
export const importTableRows = (table: ImportReviewTable): number => table.received_rows ?? table.counts.total;

/** Name of a table as its file says it; the file name stands in for a CSV without sheets. */
export function importTableName(table: ImportReviewTable, sources: readonly ImportSourceView[]): string {
  const file = sources.find((source) => source.source_id === table.source_id)?.file_name ?? '';
  // «conteo.jpg · a mano»: a table written by hand has no name of its own in the file.
  if (table.extracted_by === 'manual') return [file, table.locator].filter(Boolean).join(' · ');
  return table.locator || file;
}

/** How an electronic invoice is going in «Documentos recibidos», said the same everywhere. */
export function importReceivedText({ status, message }: NonNullable<ImportReviewTable['received_document']>): string {
  const { received } = IMPORT_REVIEW_COPY;
  if (status === 'registered') return received.registered;
  if (status === 'registering') return received.registering;
  return status === 'failed' ? received.failed(message ?? '') : received.pending;
}

/** Where a table goes, or why it does not load. */
export function importTableFate(table: ImportReviewTable): string {
  const copy = IMPORT_REVIEW_COPY;
  if (table.unsupported_kind === 'hidden_sheet') return copy.hiddenSheet;
  if (table.unsupported_kind) {
    return copy.archived(table.unsupported_kind === 'other' ? null : IMPORT_UNSUPPORTED_LABELS[table.unsupported_kind]);
  }
  if (table.ignored_reason) return copy.ignored[table.ignored_reason];
  if (table.deferred_kind) {
    return isAccountingDeferredTable(table)
      ? copy.deferredAccounting(IMPORT_TARGET_LABELS[table.deferred_kind])
      : copy.deferred(IMPORT_TARGET_LABELS[table.deferred_kind]);
  }
  if (table.left_out) return copy.leftOutTable;
  return table.target ? copy.tableGoesTo(IMPORT_TARGET_LABELS[table.target]) : copy.tableUndecided;
}

/** It is loaded here: not handed to an assistant nor registered as an electronic document. */
export const importTableLoads = (table: ImportReviewTable): boolean =>
  !importTableStaysOut(table) && !table.delivery && !table.received_document;

/** The only module that loads, when it is one: the buttons name what goes in («Cargar 7 productos»). */
export const importOnlyTarget = (tables: readonly ImportReviewTable[]): ImportReviewTable['target'] => {
  const targets = new Set(tables.filter(importTableLoads).map((table) => table.target));
  return targets.size === 1 ? [...targets][0] : null;
};

/** Page a row was read from (`<file>:p<page>:f<row>`); `null` in a sheet. */
export function importRowPage(rowRef: string): number | null {
  const page = /:p(\d+)(?::|$)/.exec(rowRef)?.[1];
  return page ? Number(page) : null;
}

/** Page of a table by its place in the file («pág. 3», «págs. 3–5»): the first one. */
export function importTablePage(table: Pick<ImportReviewTable, 'locator'>): number | null {
  const page = /págs?\.\s*(\d+)/i.exec(table.locator)?.[1];
  return page ? Number(page) : null;
}

/** The table was read from, or written for, that page of its file; a photo is one page. */
export function importTableHasPage(table: ImportReviewTable, source: ImportSourceView, page: number): boolean {
  if (table.source_id !== source.source_id) return false;
  const [, first, last] = /págs?\.\s*(\d+)(?:\s*[–-]\s*(\d+))?/i.exec(table.locator) ?? [];
  if (!first) return source.format === 'image' && table.extracted_by !== 'manual';
  return page >= Number(first) && page <= Number(last ?? first);
}

/** A file with pages to look at: a PDF, a scan or a photo. */
export const importHasPages = (source: ImportSourceView | undefined): boolean =>
  !!source && (source.format === 'pdf' || source.format === 'image');

const EXISTING_GROUPS: readonly ImportExistingGroup[] = ['existing', 'possible', 'other_store'];

/** What happens to the repeated rows of a group; without the detail of the server, all of them stay as they are. */
export const importGroupChoices = (existing: ImportExistingCounts | undefined, group: ImportExistingGroup): ImportExistingChoiceCounts =>
  existing?.choices?.[group] ?? { update: 0, replace: 0, create_separate: 0, keep: existing?.[group] ?? 0 };

const repeatedBy = ({ existing }: ImportReviewTable, choice: keyof ImportExistingChoiceCounts): number =>
  EXISTING_GROUPS.reduce((sum, group) => sum + importGroupChoices(existing, group)[choice], 0);

/** Rows of a table whose record is replaced; `counts.update` includes them. */
export const importReplacedRows = (table: ImportReviewTable): number => repeatedBy(table, 'replace');

/** Rows repeated inside the file, once the person asked to look at them («Revisar»). */
export function importRepeatedToReview(table: ImportReviewTable, decisions: readonly ImportDecisionView[]): number {
  const asked = decisions.find(
    (decision) => decision.kind === 'duplicate' && decision.table_id === table.table_id && decision.status === 'resolved' && decision.chosen === 'review',
  );
  return Number(asked?.details?.['rows'] ?? 0);
}

/**
 * The filters worth showing: some of the rows, never none nor all of them.
 * `inFile`: rows repeated inside the file the person wants to look at; those
 * always have theirs, which puts each one beside the ones it repeats.
 */
export function importRowFilters(table: ImportReviewTable, inFile = 0): ImportFilterPill[] {
  const { counts, existing } = table;
  // A repeated row is a warning too, unless it has something to correct.
  const replaced = importReplacedRows(table);
  const repeated = repeatedBy(table, 'keep') + repeatedBy(table, 'update') + replaced;
  const byFilter: [ImportRowFilter, number][] = [
    ['error', counts.error],
    ['warning', importDoubtfulRows(table) || Math.max(0, counts.warning - repeated)],
    ['repeated', inFile],
    ['create', counts.create],
    ['update', counts.update],
    ['existing', existing?.existing ?? 0],
    ['possible', existing?.possible ?? 0],
    ['other_store', existing?.other_store ?? 0],
    ['excluded', counts.excluded],
  ];
  const labels = IMPORT_REVIEW_COPY.filters;
  const some = byFilter.filter(([, count]) => count > 0);
  if (!inFile && !some.some(([, count]) => count < counts.total)) return [];
  return [
    { id: 'all', label: labels.all, count: counts.total },
    ...some.map(([id, count]) => ({ id, label: id === 'update' && replaced > 0 ? labels.changed : labels[id], count })),
  ];
}

export interface ImportReviewSummary {
  create: number;
  update: number;
  replace: number;
  /** Repeated rows left as they are, by what they matched. */
  existing: number;
  possible: number;
  other_store: number;
  errors: number;
  excluded: number;
  /** Repeated inside the file and the rest that does not load. */
  skipped: number;
  /** Rows of the sheets the person left out. */
  left_out: number;
  /** Rows of the sheets that go to the archive (§18.3): kept to be consulted. */
  kept: number;
  /** Rows of the other tables that do not load. */
  out_of_scope: number;
}

/** Modules this person cannot load, by table; a permission of one column does not take the table out. */
export const importBlockedTables = (missing: readonly ImportMissingPermission[]): ReadonlySet<string> =>
  new Set(missing.filter((entry) => !entry.column).map((entry) => entry.table_id));

export function importReviewSummary(
  view: Pick<ImportReviewView, 'tables' | 'missing_permissions'>,
): ImportReviewSummary {
  const blocked = importBlockedTables(view.missing_permissions ?? []);
  const sum: ImportReviewSummary = {
    create: 0,
    update: 0,
    replace: 0,
    existing: 0,
    possible: 0,
    other_store: 0,
    errors: 0,
    excluded: 0,
    skipped: 0,
    left_out: 0,
    kept: 0,
    out_of_scope: 0,
  };
  for (const table of view.tables) {
    if (table.left_out) {
      sum.left_out += importTableRows(table);
      continue;
    }
    if (importTableArchived(table)) {
      sum.kept += importTableRows(table);
      continue;
    }
    if (importTableStaysOut(table) || blocked.has(table.table_id)) {
      sum.out_of_scope += importTableRows(table);
      continue;
    }
    // Nobody said yet what this table is: its rows are a pending decision, not a result.
    // An assistant or «Documentos recibidos» takes the rest: they are not loaded here either.
    if (!table.target || !importTableLoads(table)) continue;
    const { counts, existing } = table;
    sum.create += counts.create;
    const replaced = importReplacedRows(table);
    sum.update += counts.update - replaced;
    sum.replace += replaced;
    for (const group of EXISTING_GROUPS) sum[group] += importGroupChoices(existing, group).keep;
    sum.errors += counts.error;
    sum.excluded += counts.excluded;
    sum.skipped += Math.max(0, counts.skip - repeatedBy(table, 'keep'));
  }
  return sum;
}

/** Files waiting for «Analizar» (one was removed because it did not fit). */
export const importPendingAnalysis = (sources: readonly ImportSourceView[], divided = false): ImportSourceView[] =>
  sources.filter((source) => source.status === 'pending_analysis' && (divided || !source.row_limit));

/** A table written by hand for a page that has nothing yet: its data would be left out in silence. */
export const importEmptyManual = (table: ImportReviewTable): boolean =>
  table.extracted_by === 'manual' && (table.counts.total === 0 || !!table.unwritten) && importTablePage(table) !== null;

/** «Detectado: exportación de Siigo · Productos». */
export function importDetectedText(table: ImportReviewTable): string | null {
  const notice = table.notices?.find((entry) => entry.key === 'imports.notice.source_system_detected');
  const system = notice?.params?.['system'];
  if (!system) return null;
  const module = table.target ? IMPORT_TARGET_LABELS[table.target] : (notice.params?.['target'] ?? '');
  return IMPORT_REVIEW_COPY.detected(system, module);
}

/** «Se leyeron las primeras 200 columnas», when the sheet brought more. */
export function importTruncatedText(table: ImportReviewTable): string | null {
  const notice = table.notices?.find((entry) => entry.key === 'imports.notice.columns_truncated');
  return notice ? IMPORT_REVIEW_COPY.columnsTruncated(notice.params?.['max'] ?? '200') : null;
}

/**
 * Modules loaded from more than one file whose rows are recognized by name
 * too: two people with the same name are only compared inside each file.
 */
export function importModulesAcrossFiles(tables: readonly ImportReviewTable[]): ('customers' | 'suppliers')[] {
  return (['customers', 'suppliers'] as const).filter(
    (target) =>
      new Set(tables.filter((table) => table.target === target && !importTableStaysOut(table)).map((table) => table.source_id))
        .size > 1,
  );
}

/** Answered in «Columnas» and not in the decision zone; how the whole table is sold is no column. */
export const importIsColumnDecision = (decision: ImportDecisionView): boolean =>
  decision.kind === 'column' || (decision.kind === 'format' && !importIsMeasureDecision(decision));

/** Cards closed by their action and not by an answer. */
const ACTION_DECISIONS: readonly ImportDecisionView['kind'][] = ['row_limit', 'staging_capacity', 'fiscal_not_ready'];
export const importIsActionDecision = (decision: ImportDecisionView): boolean => ACTION_DECISIONS.includes(decision.kind);

const NONE_REPEATED = 'Ya no quedan registros repetidos en el archivo';

export function importDecisionTextOf(
  decision: ImportDecisionView,
  view: ImportReviewView,
  columns?: ImportReviewColumns,
): ImportDecisionText {
  const table = view.tables.find((entry) => entry.table_id === decision.table_id);
  const text = importDecisionText(decision, {
    sheet: table ? importTableName(table, view.sources) : '',
    column: decision.column ? importColumnHeader(decision.column, columns) : '',
    target: table?.target ?? null,
  });
  // The card stays with its answer once the last repeated one was solved.
  return decision.kind === 'duplicate' && decision.details?.['keys'] === 0 ? { ...text, title: NONE_REPEATED } : text;
}

/** The card came back with the option of reverting the loads `value` picked: there is something to see. */
export function importOffersLoads(decision: ImportDecisionView, value: string): boolean {
  const asked = importAutoEntriesAnswer(value);
  if (asked?.stock?.kind !== 'revert') return false;
  const picked = [...asked.stock.groups].sort().join('+');
  return decision.options.some((option) => {
    const answer = importAutoEntriesAnswer(option.value);
    return answer?.autos === asked.autos && answer.stock?.kind === 'revert' && [...answer.stock.groups].sort().join('+') === picked;
  });
}

/** Name of a column by its ref; without a header, its place in the sheet. */
export function importColumnHeader(ref: string, columns?: ImportReviewColumns): string {
  const header =
    columns?.columns.find((column) => column.column === ref)?.header ||
    columns?.derived_columns.find((column) => column.column === ref)?.header;
  if (header) return header;
  const index = Number.parseInt(ref.replace('~', ''), 10);
  return IMPORT_REVIEW_COPY.columnUnnamed(Number.isNaN(index) ? 1 : index + 1);
}
