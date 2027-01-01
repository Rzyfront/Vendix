import { IMPORT_TARGET_LABELS } from '../../../constants/copy/common';
import { IMPORT_TARGET_ICONS } from '../../../constants/import-target-icons';
import { IMPORT_REVIEW_COPY, type ImportDecisionText, importDecisionText, importIsMeasureDecision } from '../../../constants/copy/review';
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
import type { ImportDecisionView, ImportSourceView, ImportTargetKey } from '../../../../../../../../shared/constants/imports-contract';

/** What the screen derives from the server view (ODD §14.4, §18.4). No state and no requests. */

export type ImportRowFilter =
  | 'all'
  | 'error'
  | 'warning'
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
  create: { action: 'create' },
  update: { action: 'update' },
  existing: { match: 'existing' },
  possible: { match: 'possible' },
  other_store: { match: 'other_store' },
  excluded: { status: 'excluded' },
};

export const importFilterQuery = (filter: ImportRowFilter): ImportRowsQuery => FILTER_QUERIES[filter];

/** Recognized, but it does not load: totals, hidden, deferred, unsupported or left out by the person. */
export const importTableStaysOut = (table: ImportReviewTable): boolean =>
  !!table.left_out || !!table.ignored_reason || !!table.deferred_kind || !!table.unsupported_kind;

/** Rows the file brings in a table, also when none was staged. */
export const importTableRows = (table: ImportReviewTable): number => table.received_rows ?? table.counts.total;

/** Name of a table as its file says it; the file name stands in for a CSV without sheets. */
export function importTableName(table: ImportReviewTable, sources: readonly ImportSourceView[]): string {
  return table.locator || sources.find((source) => source.source_id === table.source_id)?.file_name || '';
}

const EXISTING_GROUPS: readonly ImportExistingGroup[] = ['existing', 'possible', 'other_store'];

/** What happens to the repeated rows of a group; without the detail of the server, all of them stay as they are. */
export const importGroupChoices = (existing: ImportExistingCounts | undefined, group: ImportExistingGroup): ImportExistingChoiceCounts =>
  existing?.choices?.[group] ?? { update: 0, replace: 0, create_separate: 0, keep: existing?.[group] ?? 0 };

const repeatedBy = ({ existing }: ImportReviewTable, choice: keyof ImportExistingChoiceCounts): number =>
  EXISTING_GROUPS.reduce((sum, group) => sum + importGroupChoices(existing, group)[choice], 0);

/** Rows of a table whose record is replaced; `counts.update` includes them. */
export const importReplacedRows = (table: ImportReviewTable): number => repeatedBy(table, 'replace');

/** The filters worth showing: some of the rows, never none nor all of them. */
export function importRowFilters(table: ImportReviewTable): ImportFilterPill[] {
  const { counts, existing } = table;
  // A repeated row is a warning too, unless it has something to correct.
  const replaced = importReplacedRows(table);
  const repeated = repeatedBy(table, 'keep') + repeatedBy(table, 'update') + replaced;
  const byFilter: [ImportRowFilter, number][] = [
    ['error', counts.error],
    ['warning', Math.max(0, counts.warning - repeated)],
    ['create', counts.create],
    ['update', counts.update],
    ['existing', existing?.existing ?? 0],
    ['possible', existing?.possible ?? 0],
    ['other_store', existing?.other_store ?? 0],
    ['excluded', counts.excluded],
  ];
  const labels = IMPORT_REVIEW_COPY.filters;
  const some = byFilter.filter(([, count]) => count > 0);
  if (!some.some(([, count]) => count < counts.total)) return [];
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
    out_of_scope: 0,
  };
  for (const table of view.tables) {
    if (table.left_out) {
      sum.left_out += importTableRows(table);
      continue;
    }
    if (importTableStaysOut(table) || blocked.has(table.table_id)) {
      sum.out_of_scope += importTableRows(table);
      continue;
    }
    // Nobody said yet what this table is: its rows are a pending decision, not a result.
    if (!table.target) continue;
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

/** What a module needs from the person, the most urgent first when there is more than one thing. */
export type ImportModuleState = 'undecided' | 'blocked' | 'column' | 'errors' | 'question' | 'nothing_new' | 'ready';

/** One module of the file in the overview; a sheet nobody said what it is has its own card. */
export interface ImportModuleCard {
  key: string;
  label: string;
  icon: string;
  tables: string[];
  rows: number;
  create: number;
  update: number;
  /** Repeated rows that stay as they are. */
  kept: number;
  errors: number;
  state: ImportModuleState;
}

/** The tables that load, by module and in the order of the file. */
export function importModuleCards(
  tables: readonly ImportReviewTable[],
  context: {
    sources: readonly ImportSourceView[];
    /** Tables with a required column still to choose. */
    missing: ReadonlySet<string>;
    /** Tables with a question still open. */
    asking: ReadonlySet<string>;
    missing_permissions: readonly ImportMissingPermission[];
  },
): ImportModuleCard[] {
  const blocked = importBlockedTables(context.missing_permissions);
  const groups = new Map<string, { target: ImportTargetKey | null; tables: ImportReviewTable[] }>();
  for (const table of tables) {
    const key = table.target ?? `table:${table.table_id}`;
    const group = groups.get(key) ?? { target: table.target, tables: [] };
    group.tables.push(table);
    groups.set(key, group);
  }
  return [...groups].map(([key, { target, tables: mine }]) => {
    const sum = importReviewSummary({ tables: mine });
    const has = (ids: ReadonlySet<string>): boolean => mine.some((table) => ids.has(table.table_id));
    const update = sum.update + sum.replace;
    const state = ((): ImportModuleState => {
      if (!target) return 'undecided';
      if (mine.every((table) => blocked.has(table.table_id))) return 'blocked';
      if (has(context.missing)) return 'column';
      if (sum.errors > 0) return 'errors';
      if (has(context.asking)) return 'question';
      return sum.create + update === 0 ? 'nothing_new' : 'ready';
    })();
    return {
      key,
      label: target ? IMPORT_TARGET_LABELS[target] : importTableName(mine[0], context.sources),
      icon: target ? IMPORT_TARGET_ICONS[target] : 'help-circle',
      tables: mine.map((table) => table.table_id),
      rows: mine.reduce((total, table) => total + table.counts.total, 0),
      create: sum.create,
      update,
      kept: sum.existing + sum.possible + sum.other_store,
      errors: sum.errors,
      state,
    };
  });
}

/** Files waiting for «Analizar» (one was removed because it did not fit). */
export const importPendingAnalysis = (sources: readonly ImportSourceView[]): ImportSourceView[] =>
  sources.filter((source) => source.status === 'pending_analysis' && !source.row_limit);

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

export function importDecisionTextOf(
  decision: ImportDecisionView,
  view: ImportReviewView,
  columns?: ImportReviewColumns,
): ImportDecisionText {
  const table = view.tables.find((entry) => entry.table_id === decision.table_id);
  return importDecisionText(decision, {
    sheet: table ? importTableName(table, view.sources) : '',
    column: decision.column ? importColumnHeader(decision.column, columns) : '',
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
