import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type { ImportDocumentCheckView } from '../../contracts/imports-contract';
import { headerSemantic } from '../../normalize/semantic-types';
import { TableNormalizer } from '../../normalize/table-normalizer';
import { cellText, isNumericText, parseQuantityCell } from '../../normalize/value-parsers';
import {
  IMPORT_AI_UNCERTAIN_ROW_CONFIDENCE,
  IMPORT_AI_LOW_ROW_CONFIDENCE,
  IMPORT_AI_ROW_DOUBTS,
  DOCUMENT_DOUBT_CODES,
  OTHER_TOTAL_MESSAGE,
  UNKNOWN_TOTAL_MESSAGE,
  STACKED_TOTAL_MESSAGE,
  MAYBE_TOTAL_MESSAGE,
  ISSUE_MESSAGES,
  type DocumentDoubt,
  type DocumentCheckRow,
  type DocumentCheckTable,
  type DocumentCheckResult,
} from './document-check.types';
import { documentAmount, documentFigure, round, near } from './document-figures';
import { type ColumnRole, type Roles, rolesOf, type SummaryRow, scanOf, summaryOf, mayBeTotal } from './document-rows';
import { readHeader, headerDoubts, groupDocuments, type DocumentTables, type TotalCheck, countsOf, checkTotals } from './document-totals';

export {
  IMPORT_AI_UNCERTAIN_ROW_CONFIDENCE,
  IMPORT_AI_LOW_ROW_CONFIDENCE,
  IMPORT_AI_TRUNCATED_PAGE_REASON,
  IMPORT_AI_UNRECOVERED_VALUE_REASON,
  IMPORT_AI_ROW_DOUBTS,
  DOCUMENT_DOUBT_CODES,
  type DocumentDoubt,
  manualPageLocator,
  isDocumentTable,
  documentTablePage,
  type DocumentCheckColumn,
  type DocumentCheckRow,
  type DocumentCheckTable,
  type DocumentCheckResult,
} from './document-check.types';
export { documentAmount, printedAmount, documentFigure } from './document-figures';
export { summaryKind } from './document-labels';
export { documentNumbers, groupDocuments, documentTotalDigest } from './document-totals';

/**
 * Check of what was read from a document (E4, §7.2; u4-03): figures and dates
 * in the local format, the DV of the NITs, lines against the printed total,
 * debits against credits, rows read twice where two strips or pages overlap,
 * and empty columns. Pure rules over the staged rows, without AI: they run
 * again after every edit, so a doubt goes away when the person fixes it.
 *
 * A doubt never blocks by itself: the row stays, with its reason. Only a
 * total that does not match keeps the table from being loaded, until the
 * person fixes it or accepts the difference (§7.5).
 */

// ─── Debits and credits ─────────────────────────────────────────────────────

/**
 * Entries of a journal: sum of debits = sum of credits. A bank statement (no
 * account column) never balances. It is told here and asked nowhere: keeping
 * an entry that does not balance out of the books is up to the accounting
 * targets, entry by entry (§6.3).
 */
function checkDebitCredit(tables: readonly DocumentTables[]): ImportDocumentCheckView['debit_credit'] | null {
  let [debit, credit, rows] = [0, 0, 0];
  for (const { table, roles, summaries } of tables) {
    if (!table.included || !roles.debit || !roles.credit || !roles.account) continue;
    for (const row of table.rows) {
      if (row.excluded || !row.values || summaries.has(row.id)) continue;
      const [d, c] = [documentAmount(row.values[roles.debit.ref]), documentAmount(row.values[roles.credit.ref])];
      if (d === null && c === null) continue;
      debit += d ?? 0;
      credit += c ?? 0;
      rows++;
    }
  }
  if (!rows) return null;
  [debit, credit] = [round(debit), round(credit)];
  const difference = round(debit - credit);
  return {
    balanced: difference === 0,
    debit,
    credit,
    difference,
    message:
      difference === 0
        ? null
        : `Los débitos (${documentFigure(debit)}) no son iguales a los créditos (${documentFigure(credit)}). Diferencia: ${documentFigure(difference)}.`,
  };
}

// ─── Rows read twice ────────────────────────────────────────────────────────

/** Rows an overlap of two strips or pages can repeat. */
const MAX_OVERLAP_ROWS = 20;

/** Content of a row, whatever the spaces, case or accents of each reading. */
export function rowFingerprint(cells: readonly string[]): string | null {
  const key = cells.map((c) => {
    const text = cellText(c);
    const amount = isNumericText(text) ? documentAmount(text) : null;
    return amount !== null ? String(amount) : headerKey(text);
  });
  return key.some((c) => c !== '') ? key.join('\u001f') : null;
}

/**
 * The last lines of a strip or page read again at the start of the next one:
 * a block of rows followed by the same block. The same line twice in a row
 * within one page of a PDF is what the invoice says, so there it takes two.
 */
function findOverlaps(tables: readonly DocumentTables[]): Map<string, DocumentCheckRow> {
  const rows = tables.flatMap(({ table, summaries }) =>
    table.rows.flatMap((row) => {
      if (table.manual || row.excluded || !row.values || summaries.has(row.id)) return [];
      const key = rowFingerprint(table.columns.map((c) => row.values![c.ref] ?? ''));
      return key === null ? [] : [{ row, key, photo: table.photo }];
    }),
  );
  const repeated = new Map<string, DocumentCheckRow>();
  for (let at = 1; at < rows.length; at++) {
    for (let size = Math.min(MAX_OVERLAP_ROWS, at, rows.length - at); size >= 1; size--) {
      const crossesPage = rows[at - 1].row.page !== rows[at].row.page;
      if (size === 1 && !crossesPage && !rows[at].photo) continue;
      let same = true;
      for (let k = 0; k < size && same; k++) same = rows[at - size + k].key === rows[at + k].key;
      if (!same) continue;
      for (let k = 0; k < size; k++) repeated.set(rows[at + k].row.id, rows[at - size + k].row);
      at += size - 1;
      break;
    }
  }
  return repeated;
}

// ─── Cells ──────────────────────────────────────────────────────────────────

/** Figures, dates, NITs… of the live rows that do not read as their column says. */
function cellIssues(table: DocumentCheckTable, summaries: ReadonlyMap<string, SummaryRow>): Map<string, DocumentDoubt[]> {
  const out = new Map<string, DocumentDoubt[]>();
  const rows = table.rows.filter(
    (row) => !row.excluded && row.values && !summaries.has(row.id) && table.columns.some((c) => cellText(row.values![c.ref]) !== ''),
  );
  if (!rows.length || !table.columns.length) return out;
  const [normalized] = new TableNormalizer().normalize({
    table_key: table.id,
    locator: '',
    headers: table.columns.map((c, i) => c.header || `Columna ${i + 1}`),
    rows: rows.map((row) => table.columns.map((c) => row.values![c.ref] ?? '')),
  });
  for (const read of normalized?.rows ?? []) {
    const row = rows[read.row_number - 1];
    if (!row) continue;
    normalized.columns.forEach((column, i) => {
      const code = read.cells[i]?.issue;
      const target = table.columns[column.source_index];
      if (!code || !target) return;
      out.set(row.id, [...(out.get(row.id) ?? []), { column: target.ref, code, message: ISSUE_MESSAGES[code] }]);
    });
  }
  return out;
}

const NUMERIC_ROLES: readonly ColumnRole[] = ['amount', 'value', 'price', 'quantity', 'debit', 'credit'];

/** A figure column whose header names it, even when most of its cells were misread. */
function misreadFigures(table: DocumentCheckTable, roles: Roles, row: DocumentCheckRow): DocumentDoubt[] {
  return NUMERIC_ROLES.flatMap((role) => {
    const column = roles[role];
    if (!column) return [];
    const text = cellText(row.values?.[column.ref]);
    if (!/\d/.test(text) || documentAmount(text) !== null || parseQuantityCell(text) !== null) return [];
    // A column the header calls something else («Total entregas») is not judged.
    const semantic = headerSemantic(column.header);
    if (semantic && !['money', 'number', 'quantity', 'integer', 'percent'].includes(semantic)) return [];
    return [{ column: column.ref, code: 'invalid_number', message: ISSUE_MESSAGES.invalid_number }];
  });
}

// ─── The check ──────────────────────────────────────────────────────────────

/** Every rule over the tables of ONE file, in page order. */
export function validateDocumentExtraction(tables: readonly DocumentCheckTable[]): DocumentCheckResult {
  const result: DocumentCheckResult = { rows: new Map(), tables: new Map(), totals: [] };
  const read = tables.map((table): DocumentTables => {
    const roles = rolesOf(table);
    const summaries = new Map<string, SummaryRow>();
    const scan = scanOf(table, roles);
    for (const row of table.rows) {
      const summary = summaryOf(scan, row);
      if (summary) summaries.set(row.id, summary);
    }
    return { table, roles, summaries };
  });
  const byTable = new Map(read.map((entry) => [entry.table, entry]));
  for (const group of [...groupDocuments(tables.filter((t) => !t.copy)), ...tables.filter((t) => t.copy).map((t) => [t])]) {
    // Only what somebody wrote: there is no reading to check.
    if (group.every((table) => table.manual)) continue;
    const documents = group.map((table) => byTable.get(table)!);
    const repeated = findOverlaps(documents.filter(({ table }) => table.included));
    // Some of its rows do not add up to what the whole document says.
    const partial = group.some((table) => table.partial);
    const debitCredit = partial ? null : checkDebitCredit(documents);
    // A journal prints the totals of two columns, not the one of an invoice.
    const journal = !!debitCredit || documents.some(({ roles }) => roles.debit && roles.credit);
    const { checks, unassigned } = journal || partial ? { checks: [], unassigned: false } : checkTotals(documents);
    // Without lines with a value nothing was compared, unless they were left out.
    const lines = journal || partial ? [] : documents.filter(({ table, summaries }) => table.included && table.rows.some((row) => !row.excluded && row.values && !summaries.has(row.id)));
    const counts = lines.length ? countsOf(lines) : null;
    for (const { tables: mine, total } of checks) result.totals.push({ table_ids: mine.map(({ table }) => table.id), total });

    for (const { table, roles, summaries } of documents) {
      const check = checks.find((c) => c.tables.some((entry) => entry.table === table));
      const total = check?.total;
      const issues = table.manual ? new Map<string, DocumentDoubt[]>() : cellIssues(table, summaries);
      let doubtful = 0;
      for (const row of table.rows) {
        const doubts = table.manual || row.excluded || !row.values ? [] : rowDoubts(row, table, roles, summaries.get(row.id), issues.get(row.id) ?? [], repeated.get(row.id), check, partial);
        const low = doubts.some((d) => d.code === IMPORT_AI_ROW_DOUBTS.truncated_page.code || d.code === IMPORT_AI_ROW_DOUBTS.unrecovered_value.code);
        if (doubts.length) doubtful++;
        result.rows.set(row.id, {
          doubts,
          confidence: doubts.length ? (low ? IMPORT_AI_LOW_ROW_CONFIDENCE : IMPORT_AI_UNCERTAIN_ROW_CONFIDENCE) : null,
        });
      }
      const live = table.rows.filter((row) => !row.excluded && row.values && !summaries.has(row.id));
      result.tables.set(table.id, {
        doubtful_rows: doubtful,
        empty_columns: live.length ? table.columns.filter((c) => live.every((row) => cellText(row.values![c.ref]) === '')).map((c) => c.ref) : [],
        header_doubts: headerDoubts(readHeader(table.header), { check, unassigned, counts }),
        ...(total ? { total } : {}),
        ...(debitCredit ? { debit_credit: debitCredit } : {}),
      });
    }
  }
  return result;
}

function rowDoubts(
  row: DocumentCheckRow,
  table: DocumentCheckTable,
  roles: Roles,
  summary: SummaryRow | undefined,
  issues: readonly DocumentDoubt[],
  twin: DocumentCheckRow | undefined,
  check: TotalCheck | undefined,
  partial: boolean,
): DocumentDoubt[] {
  const doubts: DocumentDoubt[] = [];
  const add = (doubt: DocumentDoubt): void => {
    if (!doubts.some((d) => d.column === doubt.column && d.code === doubt.code)) doubts.push(doubt);
  };
  const known = new Set(table.columns.map((c) => c.ref));
  const unwritten = (ref: string): boolean => known.has(ref) && !row.edited.has(ref);

  // A row of a cut page may also have a value that was lost: both are told.
  for (const column of row.unrecovered.filter(unwritten)) add({ column, ...IMPORT_AI_ROW_DOUBTS.unrecovered_value });
  if (row.doubt && !(row.doubt.code === IMPORT_AI_ROW_DOUBTS.unrecovered_value.code && row.unrecovered.length)) add({ column: null, ...row.doubt });
  for (const column of row.uncertain.filter(unwritten)) {
    add({ column, code: DOCUMENT_DOUBT_CODES.uncertain, message: 'El modelo no estaba seguro' });
  }
  if (summary) {
    add({ column: null, code: DOCUMENT_DOUBT_CODES.summary, message: 'Parece un total del documento, no una línea: exclúyela para no cargarla' });
    const total = check?.total;
    if (summary.stack && !summary.stack.length && !partial) add({ column: summary.column, code: DOCUMENT_DOUBT_CODES.unchecked_total, message: STACKED_TOTAL_MESSAGE });
    for (const { kind, amount, column, unnamed } of summary.stack ?? [summary]) {
      const compared = !!total && (unnamed ? near(total.printed, amount) : kind === total.against);
      if (total && compared && !total.balanced) {
        add({ column, code: DOCUMENT_DOUBT_CODES.total, message: `No cuadra con el total impreso: ${documentFigure(total.printed)} vs ${documentFigure(total.expected)}` });
      }
      if ((compared && check?.unexplained.includes(amount)) || (kind === 'subtotal' && check?.contradicted.includes(amount))) {
        add({ column, code: DOCUMENT_DOUBT_CODES.other_total, message: OTHER_TOTAL_MESSAGE });
      }
      if (unnamed && !partial && !check?.known.some((figure) => near(figure, amount))) {
        add({ column, code: DOCUMENT_DOUBT_CODES.unknown_total, message: UNKNOWN_TOTAL_MESSAGE });
      }
    }
    return doubts;
  }
  for (const doubt of [...issues, ...misreadFigures(table, roles, row)]) add(doubt);
  if (mayBeTotal(table, row)) add({ column: null, code: DOCUMENT_DOUBT_CODES.unknown_total, message: MAYBE_TOTAL_MESSAGE });
  if (twin) {
    const where = twin.page === row.page ? '' : ` de la pág. ${twin.page}`;
    add({ column: null, code: DOCUMENT_DOUBT_CODES.duplicate, message: `Parece repetida: es igual a la fila ${twin.row_number}${where}` });
  }
  return doubts;
}
