import { IMPORT_TARGET_LABELS, IMPORT_UNSUPPORTED_LABELS } from '../classify/cascade/target-labels';
import { IMPORT_ENABLED_SCOPE, VEX_CHAT_CONFIRM_MAX_ROWS } from '../contracts/import-decisions';
import {
  IMPORT_TARGET_MOVEMENTS,
  IMPORT_VEX_HANDOFF_MOVEMENTS,
  isImportMovementKind,
  importTargetEnabled,
  isImportTargetKey,
  type ImportDecisionKind,
  type ImportDecisionView,
  type ImportTargetKey,
  type MovementKind,
} from '../contracts/imports-contract';
import type { ImportRunViewService, StagingTableView } from '../staging/import-run-view.service';

/**
 * Rule D7 as pure functions (odd/tasks/importador-universal.md §10.3): what an
 * assistant may confirm in the chat and why the rest goes to the Importer.
 * The server (`ImportVexEligibility`) and the Vex tools read the same ones.
 */

/**
 * Vex opens with O5, together with the classifier and the free text (§16.1,
 * §18.4: B1 has no Vex). Until that line of the scope changes nobody is offered
 * the importer, and the old loads stay as the way Vex has today (D4).
 */
export const importVexEnabled = (): boolean => IMPORT_ENABLED_SCOPE.classifier && IMPORT_ENABLED_SCOPE.free_text;

/** Loose stock adjustments dictated in the chat; from here on it is a load (D13). */
export const VEX_CHAT_MAX_STOCK_STEPS = 5;

export type ImportVexRunView = Awaited<ReturnType<ImportRunViewService['view']>>;

/** Why the rest is done in the Importer (closed ids of §10.4; texts of §14.9). */
export type ImportVexHandoffReason =
  | 'stock'
  | 'accounting'
  | 'rows'
  | 'ai_consent'
  | 'ai_unavailable'
  | 'ai_review'
  | 'ai_rows'
  | 'layout'
  | 'file'
  | 'importer_action'
  | 'unsupported';

/** A table the chat cannot complete: no header row, or required data nobody mapped. */
export type ImportVexLayoutGap = 'no_header' | 'missing_fields';

export interface ImportVexRuleInput {
  view: ImportVexRunView;
  /** `table_id` → what the chat cannot fix in it. */
  gaps?: ReadonlyMap<string, ImportVexLayoutGap>;
  /** Columns without a single value (`importVexColumnKey`): their movement writes nothing. */
  blank?: ReadonlySet<string>;
  /** Rows the assistant already has in this conversation (24 h). */
  used?: number;
}

/** Cards the chat answers (§10.2); the repeated ones only to leave the others out. */
const CHAT_DECISION_KINDS: readonly ImportDecisionKind[] = ['target', 'column', 'duplicate', 'price_change'];
const DUPLICATE_CHAT_CHOICES: readonly string[] = ['keep_last', 'keep_first', 'skip'];
const STOCK_MOVEMENTS: readonly MovementKind[] = ['initial_stock', 'stock_count', 'stock_adjustment'];
const STOCK_CARDS: readonly ImportDecisionKind[] = ['column_movement', 'location', 'approval', 'layaway_stock'];
/** Any other card, also one added later, is neither stock nor accounting. */
export const ACCOUNTING_CARDS: readonly ImportDecisionKind[] = [
  'period', 'balance_columns', 'balance_sign', 'result_accounts', 'opening_plug', 'opening_includes_subledgers', 'opening_includes_advances', 'opening_includes_expenses', 'opening_double_count',
  'opening_exists', 'opening_overlap', 'auto_entries_overlap', 'puc_seed', 'puc_intermediate', 'puc_existing_conflict', 'puc_nature_conflict',
  'puc_leaf_with_entries', 'puc_leaf_mapped', 'fiscal_not_ready', 'journal_grouping',
  'journal_repeated', 'stock_difference', 'portfolio_overlap',
];

export const importVexCount = (n: number, one: string, many: string): string => `${n.toLocaleString('es-CO')} ${n === 1 ? one : many}`;
const count = importVexCount;

export const importVexColumnKey = (tableId: string, column: string): string => `${tableId}|${column}`;

/** Effective movements (§10.3): the one of the table and those of its columns with at least one value. */
const movementsOf = (table: StagingTableView, blank?: ReadonlySet<string>): MovementKind[] =>
  [
    table.movement,
    ...table.columns.filter((c) => !blank?.has(importVexColumnKey(table.table_id, c.column))).map((c) => c.movement),
  ].filter((m): m is MovementKind => !!m);

/** A table that would load: with a module, neither left out nor outside the delivery. */
export const importTableLoads = (table: StagingTableView): boolean =>
  !!table.target && !table.left_out && !table.ignored_reason && !table.deferred_kind && !table.unsupported_kind;

const highImpact = (movements: readonly MovementKind[]): 'stock' | 'accounting' | null => {
  const high = movements.filter((m) => IMPORT_VEX_HANDOFF_MOVEMENTS.includes(m));
  if (high.length === 0) return null;
  return high.some((m) => STOCK_MOVEMENTS.includes(m)) ? 'stock' : 'accounting';
};

/** Serials are inventory (§10.3, D13) although their movement is a plain `create`. */
const STOCK_TARGETS: readonly string[] = ['serial_numbers'];

export const isImportVexHighImpact = (movement: MovementKind): boolean => IMPORT_VEX_HANDOFF_MOVEMENTS.includes(movement);

const tableImpact = (table: StagingTableView, blank?: ReadonlySet<string>): 'stock' | 'accounting' | null =>
  table.target && STOCK_TARGETS.includes(table.target) ? 'stock' : highImpact(movementsOf(table, blank));

/** A module whose every movement is stock or accounting cannot be chosen in the chat. */
const targetImpact = (target: string): 'stock' | 'accounting' | null => {
  if (!isImportTargetKey(target)) return null;
  if (STOCK_TARGETS.includes(target)) return 'stock';
  const movements = IMPORT_TARGET_MOVEMENTS[target];
  return movements.every((m) => IMPORT_VEX_HANDOFF_MOVEMENTS.includes(m)) ? highImpact(movements) : null;
};

/** Why a new import of this module starts in the Importer, before there is a file to look at. */
export const newImportReason = (target?: ImportTargetKey): ImportVexHandoffReason =>
  target && !importTargetEnabled(target) ? 'unsupported' : (target && targetImpact(target)) || 'file';

/** Options of a card the chat may offer. */
export function chatOptions(card: ImportDecisionView): ImportDecisionView['options'] {
  if (card.kind === 'duplicate') return card.options.filter((o) => DUPLICATE_CHAT_CHOICES.includes(o.value));
  if (card.kind === 'target') return card.options.filter((o) => !targetImpact(o.value));
  return card.options;
}

export const answeredInChat = (card: ImportDecisionView): boolean =>
  card.impact === 'low' && !card.requires_typed_confirmation && CHAT_DECISION_KINDS.includes(card.kind) && chatOptions(card).length > 0;

function cardReason(card: ImportDecisionView, tables: readonly StagingTableView[]): ImportVexHandoffReason {
  if (STOCK_CARDS.includes(card.kind)) return 'stock';
  const table = tables.find((t) => t.table_id === card.table_id);
  const ofTarget = [card.suggested, table?.target].map((t) => (t ? targetImpact(t) : null)).find(Boolean);
  if (ofTarget) return ofTarget;
  if (card.kind === 'movement') return highImpact(card.options.map((o) => o.value).filter(isImportMovementKind)) ?? 'importer_action';
  return ACCOUNTING_CARDS.includes(card.kind) ? 'accounting' : 'importer_action';
}

/** Why this answer is given in the Importer, or `null` when the chat may give it. */
export function answerHandoffReason(
  card: ImportDecisionView,
  value: string,
  tables: readonly StagingTableView[],
): ImportVexHandoffReason | null {
  if (!answeredInChat(card)) return cardReason(card, tables);
  const impact = card.kind === 'target' ? targetImpact(value) : null;
  if (impact) return impact;
  const offered = (options: ImportDecisionView['options']) => options.some((o) => o.value === value);
  return offered(card.options) && !offered(chatOptions(card)) ? 'importer_action' : null;
}

/** Rows of the file this run would load: not excluded, not skipped, of the tables that load (D7). */
export function importVexRows(view: ImportVexRunView): number {
  if (view.confirm_mode === 'save_only') return 0;
  return view.tables.filter(importTableLoads).reduce((n, { counts }) => n + Math.max(0, counts.total - counts.excluded - counts.skip), 0);
}

/** Why this run is finished in the Importer, or `null` when the chat can follow. */
export function handoffReasonOf({ view, gaps, blank, used = 0 }: ImportVexRuleInput): ImportVexHandoffReason | null {
  if (view.status === 'needs_input') {
    if (view.needs_input_reason === 'ai_consent') return 'ai_consent';
    if (view.needs_input_reason === 'ai_unavailable') return 'ai_unavailable';
    if (view.needs_input_reason === 'approval') return 'stock';
    if (view.needs_input_reason !== 'decisions') return 'importer_action';
  }
  if (view.status !== 'ready' && view.status !== 'needs_input') return null;
  const tables = view.tables.filter(importTableLoads);
  const impacts = tables.map((t) => tableImpact(t, blank));
  if (impacts.includes('stock')) return 'stock';
  if (impacts.includes('accounting')) return 'accounting';
  if (view.stock_entry) return 'stock';
  if (tables.some((t) => t.extracted_by === 'ai')) return 'ai_review';
  // Its files are not read here (§10.2): only the general link.
  if (tables.some((t) => t.target === 'product_images_zip')) return 'importer_action';
  if (tables.some((t) => gaps?.has(t.table_id))) return 'layout';
  const rows = importVexRows(view);
  if (rows > 0 && rows + used > VEX_CHAT_CONFIRM_MAX_ROWS) return 'rows';
  const card = view.decisions.find((d) => d.status === 'open' && !answeredInChat(d));
  if (card) return cardReason(card, view.tables);
  return view.tables.length > 0 && view.tables.every(outOfScope) ? 'unsupported' : null;
}

const outOfScope = (table: StagingTableView): boolean => !!(table.unsupported_kind || table.deferred_kind);

/** What is said of a table that does not load here (§14.9): its type is never confused with a deferred one. */
export function importTableNote(table: StagingTableView): string | null {
  if (table.unsupported_kind === 'hidden_sheet') {
    return 'Hoja oculta: no se carga. Si la necesitas, muéstrala en Excel y vuelve a subir el archivo';
  }
  if (table.unsupported_kind) {
    const label = table.unsupported_kind === 'other' ? 'Este tipo de dato' : IMPORT_UNSUPPORTED_LABELS[table.unsupported_kind];
    return `${label}: Se guarda para consulta`;
  }
  if (table.deferred_kind) return `${IMPORT_TARGET_LABELS[table.deferred_kind]}: aún no se importa aquí`;
  return table.left_out || table.ignored_reason ? 'No se carga' : null;
}

const FIXED_MESSAGES: Partial<Record<ImportVexHandoffReason, string>> = {
  ai_unavailable: 'Tu plan no incluye saldo de IA: escríbelo a mano en el Importador',
  ai_review: 'Hay datos leídos con IA: revísalos antes de cargar',
  ai_rows: 'Son filas leídas con IA de un documento: se revisan en el Importador',
  file: 'Los archivos se analizan en el Importador',
  stock: 'Incluye inventario',
  accounting: 'Incluye contabilidad',
  rows: `Pasa de las ${VEX_CHAT_CONFIRM_MAX_ROWS} filas que puedo confirmar aquí`,
};

/** Text of a handoff that has no run to look at. */
export const importHandoffMessage = (reason: ImportVexHandoffReason, context?: ImportTargetKey): string =>
  reason === 'unsupported' && context
    ? `${IMPORT_TARGET_LABELS[context]}: aún no se importa aquí`
    : FIXED_MESSAGES[reason] ?? 'Esto se hace en el Importador, donde ves el costo y lo confirmas tú';

/** Text of §14.9 for a handoff of this run. */
export function handoffMessageOf(reason: ImportVexHandoffReason, { view, gaps, blank, used = 0 }: ImportVexRuleInput): string {
  const rowsOf = (kind: 'stock' | 'accounting') =>
    view.tables.filter((t) => importTableLoads(t) && tableImpact(t, blank) === kind).reduce((n, t) => n + t.counts.total, 0);
  switch (reason) {
    case 'stock': {
      const rows = rowsOf('stock');
      return rows > 0 ? `Incluye inventario de ${count(rows, 'fila', 'filas')}` : importHandoffMessage(reason);
    }
    case 'accounting': {
      const rows = rowsOf('accounting');
      return rows > 0 ? `Incluye contabilidad: ${count(rows, 'fila', 'filas')}` : importHandoffMessage(reason);
    }
    case 'rows':
      return rowsMessage(importVexRows(view), used);
    case 'layout': {
      const missing = view.tables.filter((t) => importTableLoads(t) && gaps?.has(t.table_id));
      const untidy = missing.find((t) => gaps?.get(t.table_id) === 'no_header');
      const pdf = view.sources.some((s) => s.source_id === untidy?.source_id && s.format === 'pdf');
      return untidy
        ? `La tabla${pdf ? ' del PDF' : ''} salió desordenada: ordénala en el Importador`
        : 'Falta decir en qué columna está un dato obligatorio: elígela en el Importador';
    }
    case 'ai_consent': {
      const pages = view.sources.reduce((n, s) => n + s.pages_unread.length, 0);
      return pages > 0
        ? `Hay ${count(pages, 'página', 'páginas')} por leer con IA: acepta el costo en el Importador`
        : 'Hay contenido por leer con IA: acepta el costo en el Importador';
    }
    case 'unsupported': {
      const notes = [...new Set(view.tables.filter(outOfScope).map(importTableNote))].filter(Boolean);
      return notes.length > 0 ? notes.join('. ') : importHandoffMessage(reason);
    }
    default:
      return importHandoffMessage(reason);
  }
}

export function rowsMessage(rows: number, used: number): string {
  const max = VEX_CHAT_CONFIRM_MAX_ROWS;
  if (rows > max || used === 0) return `Son ${count(rows, 'fila', 'filas')}: más de las ${max} que puedo confirmar aquí`;
  return `Son ${count(rows, 'fila', 'filas')} y en esta conversación ya van ${used.toLocaleString('es-CO')}: más de las ${max} que puedo confirmar aquí`;
}
