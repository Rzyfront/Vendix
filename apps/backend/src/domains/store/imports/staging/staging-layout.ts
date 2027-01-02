import { headerKey, titleKey } from '@common/ai-ingest/sheets/column-mapper';
import { parseMoneyCell } from '@common/money-kernel/parse-money-cell';
import { neverTakes } from '@common/ai-ingest/sheets/column-title-rules';
import type { FieldSpec, FieldSpecType, ImportRowIssue } from '../contracts/imports-contract';
import { decimalReading, separatorUsesOf, type SeparatorUse } from '../normalize/semantic-types';
import { isUnitNotField } from '../normalize/unit-columns';
import {
  cellText,
  foreignCurrencyOf,
  isDashZero,
  isDateText,
  isNumericText,
  parseCommaDecimalNumber,
  parseDateCell,
  parseNumberCell,
  parseQuantityCell,
  parseRenderedNumber,
  sheetErrorIn,
  unitOf,
} from '../normalize/value-parsers';
import type {
  LayoutInvalidDetail,
  LayoutSeparator,
  StagingColumnMapEntry,
  StagingLayoutOp,
  StagingRaw,
} from './staging.types';

/** Rows one `drop_rows` op may name (bounded `IN`, §7.6). */
export const STAGING_MAX_DROP_ROWS = 2_000;

/**
 * Deterministic table layout of the preview (§7.6, §7.7; D20: no AI).
 *
 * - Structural ops (`header_row`, `merge`, `drop_rows`) exist only on `raw`
 *   tables and free text; they change the column space, so `column_map`
 *   indexes refer to the table AFTER them.
 * - `split` and `parse` work on any table and never shift indexes: the extra
 *   parts of a split are their own columns (`~<col>`, `~<col>.<k>`), the same
 *   convention u2-02 uses for its `split_of` columns.
 * - The person's cell edits are keyed by column ref and overlay the result.
 */

export const MAX_SPLIT_PARTS = 20;
const SEPARATOR_TEXT_MAX = 10;

/** Ref of a base column (`"3"`) or of a split part (`"~3"`, `"~3.2"`). */
export function columnRef(index: number): string {
  return String(index);
}

export function splitPartRef(of: number, part: number): string {
  return part <= 1 ? `~${of}` : `~${of}.${part}`;
}

export function entryRef(entry: Pick<StagingColumnMapEntry, 'column_index' | 'split_of' | 'split_part'>): string | null {
  if (typeof entry.column_index === 'number') return columnRef(entry.column_index);
  if (typeof entry.split_of === 'number') return splitPartRef(entry.split_of, entry.split_part ?? 1);
  return null;
}

const STRUCTURAL = new Set(['header_row', 'merge', 'drop_rows']);

export const isStructuralOp = (op: StagingLayoutOp): boolean => STRUCTURAL.has(op.op);

// ─── Validation ─────────────────────────────────────────────────────────────

export interface LayoutValidationContext {
  /** `true` for `raw` tables and free text: structural ops allowed. */
  structural: boolean;
  /** Widest raw row of the table (before any op). */
  width: number;
  /** Whether a `row_ref` belongs to this table. */
  hasRow: (rowRef: string) => boolean;
}

function isSeparator(value: unknown): value is LayoutSeparator {
  if (value === ';' || value === '|' || value === '\t' || value === '  ') return true;
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const text = (value as { text?: unknown }).text;
    return (
      typeof text === 'string' &&
      text.length >= 1 &&
      text.length <= SEPARATOR_TEXT_MAX &&
      Object.keys(value).length === 1
    );
  }
  return false;
}

const isIndex = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0;

/**
 * Normalizes a request's ops and reports every problem with its index
 * (`IMPORT_TABLE_LAYOUT_INVALID` details, §7.6). Structural ops run first in
 * their order (each `merge` narrows the table by one); `split` / `parse` are
 * checked against the resulting width.
 */
export function validateLayoutOps(
  input: unknown[],
  ctx: LayoutValidationContext,
): { ops: StagingLayoutOp[]; errors: LayoutInvalidDetail[] } {
  const errors: LayoutInvalidDetail[] = [];
  const ops: StagingLayoutOp[] = [];
  let width = ctx.width;
  const parsed: { index: number; op: StagingLayoutOp }[] = [];

  input.forEach((raw, index) => {
    const op = raw as Record<string, unknown>;
    const suggested_by =
      typeof op?.suggested_by === 'string' ? { suggested_by: op.suggested_by } : {};
    switch (op?.op) {
      case 'split':
        if (!isIndex(op.col) || !isSeparator(op.separator)) {
          errors.push({ index, reason: 'invalid_op' });
          return;
        }
        parsed.push({ index, op: { op: 'split', col: op.col, separator: op.separator, ...suggested_by } });
        return;
      case 'parse': {
        const dateOrder = op.date_order;
        const decimal = op.decimal;
        const unit = op.unit;
        const okDate = dateOrder === undefined || dateOrder === 'dmy' || dateOrder === 'mdy' || dateOrder === 'ymd';
        const okDecimal = decimal === undefined || decimal === ',' || decimal === '.';
        const okUnit = unit === undefined || (typeof unit === 'string' && unit.trim().length > 0 && unit.length <= 16);
        if (!isIndex(op.col) || !okDate || !okDecimal || !okUnit || (dateOrder === undefined && decimal === undefined && unit === undefined)) {
          errors.push({ index, reason: 'invalid_op' });
          return;
        }
        parsed.push({
          index,
          op: {
            op: 'parse',
            col: op.col,
            ...(dateOrder !== undefined ? { date_order: dateOrder as 'dmy' | 'mdy' | 'ymd' } : {}),
            ...(decimal !== undefined ? { decimal: decimal as ',' | '.' } : {}),
            ...(unit !== undefined ? { unit: String(unit).trim() } : {}),
            ...suggested_by,
          },
        });
        return;
      }
      case 'header_row':
        if (typeof op.row_ref !== 'string') {
          errors.push({ index, reason: 'invalid_op' });
          return;
        }
        parsed.push({ index, op: { op: 'header_row', row_ref: op.row_ref, ...suggested_by } });
        return;
      case 'merge': {
        const cols = op.cols;
        if (!Array.isArray(cols) || cols.length !== 2 || !isIndex(cols[0]) || !isIndex(cols[1])) {
          errors.push({ index, reason: 'invalid_op' });
          return;
        }
        parsed.push({ index, op: { op: 'merge', cols: [cols[0], cols[1]], ...suggested_by } });
        return;
      }
      case 'drop_rows': {
        const refs = op.row_refs;
        if (
          !Array.isArray(refs) ||
          refs.length === 0 ||
          refs.length > STAGING_MAX_DROP_ROWS ||
          refs.some((r) => typeof r !== 'string')
        ) {
          errors.push({ index, reason: 'invalid_op' });
          return;
        }
        parsed.push({ index, op: { op: 'drop_rows', row_refs: [...new Set(refs as string[])], ...suggested_by } });
        return;
      }
      default:
        errors.push({ index, reason: 'invalid_op' });
    }
  });

  for (const { index, op } of parsed) {
    if (!isStructuralOp(op)) continue;
    if (!ctx.structural) {
      errors.push({ index, reason: 'grid_table' });
      continue;
    }
    if (op.op === 'merge') {
      const [a, b] = op.cols;
      if (a >= width || b >= width) errors.push({ index, reason: 'column_out_of_range' });
      else if (b !== a + 1) errors.push({ index, reason: 'not_contiguous' });
      else width -= 1;
    } else if (op.op === 'header_row') {
      if (!ctx.hasRow(op.row_ref)) errors.push({ index, reason: 'unknown_row' });
    } else if (op.op === 'drop_rows') {
      if (op.row_refs.some((ref) => !ctx.hasRow(ref))) errors.push({ index, reason: 'unknown_row' });
    }
  }
  for (const { index, op } of parsed) {
    if (op.op !== 'split' && op.op !== 'parse') continue;
    if (op.col >= Math.max(width, 0)) errors.push({ index, reason: 'column_out_of_range' });
  }

  if (errors.length === 0) {
    // Stored order: structural first (in their order), then the column ops.
    for (const { op } of parsed) if (isStructuralOp(op)) ops.push(op);
    for (const { op } of parsed) if (!isStructuralOp(op)) ops.push(op);
  }
  errors.sort((a, b) => a.index - b.index);
  return { ops, errors };
}

/** Ops as stored in `import_tables.layout_ops` (tolerant of u2-02 rows). */
export function readLayoutOps(value: unknown): StagingLayoutOp[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (op): op is StagingLayoutOp =>
      !!op && typeof op === 'object' && typeof (op as { op?: unknown }).op === 'string',
  );
}

// ─── Applying ───────────────────────────────────────────────────────────────

export interface CompiledLayout {
  merges: [number, number][];
  splits: Extract<StagingLayoutOp, { op: 'split' }>[];
  parses: Extract<StagingLayoutOp, { op: 'parse' }>[];
  dropped: ReadonlySet<string>;
  headerRowRef: string | null;
}

export function compileLayout(ops: readonly StagingLayoutOp[]): CompiledLayout {
  const merges: [number, number][] = [];
  const splits: CompiledLayout['splits'] = [];
  const parses: CompiledLayout['parses'] = [];
  const dropped = new Set<string>();
  let headerRowRef: string | null = null;
  for (const op of ops) {
    if (op.op === 'merge') merges.push(op.cols);
    else if (op.op === 'split') splits.push(op);
    else if (op.op === 'parse') parses.push(op);
    else if (op.op === 'drop_rows') op.row_refs.forEach((ref) => dropped.add(ref));
    else if (op.op === 'header_row') headerRowRef = op.row_ref;
  }
  return { merges, splits, parses, dropped, headerRowRef };
}

/** Structural part only: merged columns joined with a space. */
export function applyStructural(cells: readonly string[], layout: CompiledLayout): string[] {
  let out = cells.map((c) => cellText(c));
  for (const [a, b] of layout.merges) {
    if (a >= out.length) continue;
    const joined = [out[a], out[b] ?? ''].filter((v) => v !== '').join(' ');
    out = [...out.slice(0, a), joined, ...out.slice(b + 1)];
  }
  return out;
}

/** Where a column of the file is after the merges of the layout. */
export function mergedColumn(index: number, layout: Pick<CompiledLayout, 'merges'>): number {
  return layout.merges.reduce((at, [a]) => (at > a ? at - 1 : at), index);
}

/** Cells of the file the column `ref` is made of; `width`: cells of the widest row, for the merges. */
export function cellsOfColumn(ref: string, layout: Pick<CompiledLayout, 'merges'>, width: number): number[] {
  const written = /^~?(\d+)/.exec(ref);
  if (!written) return [];
  const column = Number(written[1]);
  if (layout.merges.length === 0) return [column];
  return Array.from({ length: width }, (_, i) => i).filter((i) => mergedColumn(i, layout) === column);
}

function splitValue(value: string, separator: LayoutSeparator): string[] {
  // «#N/A» is one thing, also split by «/».
  if (!value || sheetErrorIn(value) === value) return [value];
  let parts: string[];
  if (separator === '  ') parts = value.split(/\s{2,}/);
  else if (typeof separator === 'string') parts = value.split(separator);
  else {
    // A literal (e.g. ' talla '): case-insensitive, matched as written.
    const escaped = separator.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    parts = value.split(new RegExp(escaped, 'i'));
  }
  return parts.slice(0, MAX_SPLIT_PARTS).map((p) => p.trim());
}

/** How many parts `value` gives with the op's separator (for `parts`). */
export function splitPartsOf(value: string, separator: LayoutSeparator): number {
  return splitValue(cellText(value), separator).length;
}

/**
 * A plain number as text that every later reader (`parseMoneyCell`, §7.7)
 * reads back as the same number: with exactly three decimals «1.250» would be
 * taken for thousands, so it is written «1.2500».
 */
export function canonicalNumberText(value: number | string): string {
  const text = plainDigits(String(value));
  return /^[-+]?\d+\.\d{3}$/.test(text) ? `${text}0` : text;
}

/** «1.2e-7» → «0.00000012»: no later reader understands an exponent. */
function plainDigits(text: string): string {
  const match = /^(-?)(\d)(?:\.(\d+))?e([-+]\d+)$/.exec(text);
  if (!match) return text;
  const [, sign, unit, decimals = '', exponent] = match;
  const at = Number(exponent) + 1;
  const digits = unit + decimals;
  return at > 0 ? `${sign}${digits.padEnd(at, '0')}` : `${sign}0.${'0'.repeat(-at)}${digits}`;
}

/**
 * A figure written with that decimal separator, as plain text: «$ 1.234,50»
 * with a comma → «1234.50». `null` when the text cannot be read that way
 * («1.5» or «1,234.50» with a comma): the separator says nothing about it.
 */
export function decimalText(text: string, decimal: ',' | '.'): string | null {
  const value = decimal === ',' ? parseCommaDecimalNumber(text) : parseRenderedNumber(text);
  if (value === null) return null;
  const digits = text.replace(/[^\d.,]/g, '');
  const plain = decimal === ',' ? digits.replace(/\./g, '').replace(',', '.') : digits.replace(/,/g, '');
  return canonicalNumberText(value < 0 ? `-${plain}` : plain);
}

/** «12,5 kg» → «12,5» and « kg». */
function figureAndUnit(text: string): [string, string] {
  const [, figure, unit] = /^(.*\d)(\s*[a-záéíóú][a-záéíóú.]*)$/i.exec(text) ?? [text, text, ''];
  return [figure, unit];
}

/** `written`: the text of the file, when `value` is already a reading of it. */
function parseValue(value: string, op: Extract<StagingLayoutOp, { op: 'parse' }>, written?: string): string {
  let text = value;
  if (!text) return text;
  if (op.unit) {
    const unit = op.unit.toLowerCase();
    const lower = text.toLowerCase();
    if (lower.endsWith(unit)) text = text.slice(0, text.length - unit.length).trim();
  }
  if (op.decimal) {
    // The separator the person chose is the one of the FILE: on «1234.5», read
    // from «$ 1.234,50», a decimal comma would give 12345.
    const said = written !== undefined && isNumericText(text) ? written : text;
    const [figure, unit] = figureAndUnit(said);
    const read = decimalText(figure, op.decimal);
    if (read !== null) text = `${read}${unit}`;
  }
  if (op.date_order) {
    const iso = parseDateCell(text, op.date_order);
    if (iso) text = iso;
  }
  return text;
}

/**
 * A figure the person typed, read with the decimal separator of its column:
 * with «Punto decimal», «12.000» is 12 («12.0000»). What that separator does
 * not read, and what was already read, stays as it is.
 */
export function typedFigure(value: string, decimal: ',' | '.'): string {
  return parseValue(cellText(value), { op: 'parse', col: 0, decimal });
}

/**
 * Column values of one row after the layout and the person's edits, keyed by
 * column ref. `null` when the layout removes the row (header or dropped).
 * `figures` ({@link figureRefs}): the columns whose edits follow the answer
 * about their decimals, also when that answer changes later.
 */
export function layoutRow(
  rowRef: string,
  raw: StagingRaw,
  layout: CompiledLayout,
  figures: ReadonlySet<string> = new Set(),
): Record<string, string> | null {
  if (layout.dropped.has(rowRef) || layout.headerRowRef === rowRef) return null;
  const base = applyStructural(raw.cells ?? [], layout);
  const values: Record<string, string> = {};
  base.forEach((v, i) => {
    values[columnRef(i)] = v;
  });
  // What is split is the text of the file: «12-10-24» may not be a date.
  const said = layout.splits.length ? fileCells(raw, layout) : base;
  for (const op of layout.splits) {
    const parts = splitValue(said[op.col] ?? '', op.separator);
    const total = Math.max(op.parts ?? parts.length, parts.length);
    values[columnRef(op.col)] = parts[0] ?? '';
    for (let k = 1; k < total; k++) values[splitPartRef(op.col, k)] = parts[k] ?? '';
  }
  for (const op of layout.parses) {
    const ref = columnRef(op.col);
    if (values[ref] === undefined) continue;
    // A merge or a split leaves another text in the column.
    const whole = !layout.merges.length && !layout.splits.some((s) => s.col === op.col);
    values[ref] = parseValue(values[ref], op, whole && !raw.native?.includes(ref) ? raw.file?.[ref] : undefined);
  }
  for (const [ref, value] of Object.entries(raw.edits ?? {})) {
    const decimal = figures.has(ref) ? layout.parses.find((op) => op.decimal && columnRef(op.col) === ref)?.decimal : undefined;
    values[ref] = decimal ? typedFigure(value, decimal) : value;
  }
  return values;
}

/**
 * What the file says in the cells whose value is a reading of it, by column
 * ref: «10-02-01» where the staging reads 2001-02-10. Not where the person
 * changed the cell, split the column or answered how to read it; a unit
 * taken off («Separar la unidad») is taken off here too.
 */
export function writtenTexts(raw: StagingRaw, layout: CompiledLayout): Record<string, string> {
  const out: Record<string, string> = {};
  if (layout.merges.length) return out;
  const refs = new Set([...Object.keys(raw.file ?? {}), ...layout.parses.map((op) => columnRef(op.col))]);
  for (const ref of refs) {
    const col = Number(ref);
    const parses = layout.parses.filter((op) => op.col === col);
    const answered = !raw.native?.includes(ref) && parses.some((op) => !op.suggested_by && (op.date_order || op.decimal));
    if (answered || raw.edits?.[ref] !== undefined || layout.splits.some((op) => op.col === col)) continue;
    out[ref] = parses.reduce(
      (text, op) => (op.unit ? parseValue(text, { op: 'parse', col, unit: op.unit }) : text),
      raw.file?.[ref] ?? raw.cells[col] ?? '',
    );
  }
  return out;
}

/** The cell of `ref` is still a number of the workbook: nobody wrote it, and no merge or split made another text of it. */
export const isFileNumber = (raw: StagingRaw, ref: string, layout: CompiledLayout): boolean =>
  !!raw.native?.includes(ref) && raw.edits?.[ref] === undefined && !layout.merges.length && !layout.splits.some((op) => columnRef(op.col) === ref);

/** The row as the file says it, by base column: neither how it was read nor the person's edits. */
export function fileCells(raw: StagingRaw, layout: CompiledLayout): string[] {
  return applyStructural(
    raw.cells.map((cell, i) => raw.file?.[columnRef(i)] ?? cell),
    layout,
  );
}

/**
 * The ops of a table once the person answers a `format` card (§7.7). The
 * answer goes in as made by hand (no `suggested_by`), in place of whatever
 * the column had for the same question; `keep` only takes that away.
 */
export function answerFormat(
  ops: readonly StagingLayoutOp[],
  col: number,
  value: string,
  details: { separator?: unknown; unit?: unknown },
): StagingLayoutOp[] {
  if (value === 'split' || value === 'keep' || value === 'strip') {
    const { separator, unit } = details;
    const kind = typeof separator === 'string' ? 'split' : 'unit';
    const rest = ops.filter(
      (op) => !((op.op === 'split' || op.op === 'parse') && op.col === col && (kind === 'split' ? op.op === 'split' : op.op === 'parse' && op.unit !== undefined)),
    );
    if (value === 'split' && typeof separator === 'string') {
      return [...rest, { op: 'split', col, separator: isSeparator(separator) ? separator : { text: separator } }];
    }
    return value === 'strip' && typeof unit === 'string' ? [...rest, { op: 'parse', col, unit }] : rest;
  }
  const answer =
    value === 'dmy' || value === 'mdy' || value === 'ymd'
      ? { date_order: value as 'dmy' | 'mdy' | 'ymd' }
      : value === 'comma' || value === 'dot'
        ? { decimal: value === 'comma' ? (',' as const) : ('.' as const) }
        : null;
  if (!answer) return [...ops];
  const mine = ops.filter((op): op is Extract<StagingLayoutOp, { op: 'parse' }> => op.op === 'parse' && op.col === col);
  const merged = Object.assign({}, ...mine, { op: 'parse', col }, answer) as Extract<StagingLayoutOp, { op: 'parse' }>;
  delete merged.suggested_by;
  return [...ops.filter((op) => !(op.op === 'parse' && op.col === col)), merged];
}

/** Old column position → new one, by header (`column_map` of the table a corrected file replaces). */
export function columnsByHeader(
  before: readonly { column_index?: unknown; header?: unknown }[],
  after: readonly { index: number; header_key: string }[],
): Map<number, number> {
  const free = new Map<string, number[]>();
  for (const column of after) free.set(column.header_key, [...(free.get(column.header_key) ?? []), column.index]);
  const out = new Map<number, number>();
  for (const entry of before) {
    if (typeof entry.column_index !== 'number') continue;
    const index = free.get(headerKey(String(entry.header ?? '')))?.shift();
    if (index !== undefined) out.set(entry.column_index, index);
  }
  return out;
}

/** A column ref (`"3"`, `"~3"`, `"~3.2"`) at the new position of its base column; `null` when it is gone. */
export function movedRef(ref: string, at: ReadonlyMap<number, number>): string | null {
  // The cell of a field the file has no column for: no column moves it.
  if (ref.startsWith(VIRTUAL_REF_PREFIX)) return ref;
  const match = /^(~?)(\d+)(\.\d+)?$/.exec(ref);
  const index = match ? at.get(Number(match[2])) : undefined;
  return match && index !== undefined ? `${match[1]}${index}${match[3] ?? ''}` : null;
}

// ─── Columns of a table ─────────────────────────────────────────────────────

/** Prefix of the cells of a field without a column (`@sku`). */
export const VIRTUAL_REF_PREFIX = '@';

/**
 * Cells of the fields a target can derive (`ImportExistingHooks.derivedFields`)
 * when the file has no column for them: the person can still write the SKU or
 * the supplier code of a row.
 */
export function virtualColumns(
  fields: readonly string[],
  columns: readonly { field: string | null }[],
): { ref: string; field: string }[] {
  return fields
    .filter((field) => !columns.some((column) => column.field === field))
    .map((field) => ({ ref: `${VIRTUAL_REF_PREFIX}${field}`, field }));
}

export interface StagingColumn {
  ref: string;
  column_index: number | null;
  split_of?: number;
  split_part?: number;
  header: string;
  field: string | null;
  decided_by: string;
  movement?: StagingColumnMapEntry['movement'];
  relation?: StagingColumnMapEntry['relation'];
}

export function readColumnMap(value: unknown): StagingColumnMapEntry[] {
  if (!Array.isArray(value)) return [];
  return value.filter((e): e is StagingColumnMapEntry => !!e && typeof e === 'object');
}

/**
 * Every column of the table after its layout: `width` base columns plus the
 * parts of each split, named by `column_map`, the header row or «Columna N».
 */
export function tableColumns(
  width: number,
  columnMap: readonly StagingColumnMapEntry[],
  layout: CompiledLayout,
  headerCells: readonly string[] | null,
): StagingColumn[] {
  const byRef = new Map<string, StagingColumnMapEntry>();
  for (const entry of columnMap) {
    const ref = entryRef(entry);
    if (ref) byRef.set(ref, entry);
  }
  const structuralWidth = Math.max(0, width - layout.merges.length);
  const columns: StagingColumn[] = [];
  const add = (ref: string, column_index: number | null, fallback: string, split?: { of: number; part: number }) => {
    const entry = byRef.get(ref);
    columns.push({
      ref,
      column_index,
      ...(split ? { split_of: split.of, split_part: split.part } : {}),
      header: (entry?.header && String(entry.header)) || fallback,
      field: entry?.field ?? null,
      decided_by: String(entry?.decided_by ?? 'user'),
      ...(entry?.movement ? { movement: entry.movement } : {}),
      ...(entry?.relation ? { relation: entry.relation } : {}),
    });
  };
  for (let i = 0; i < structuralWidth; i++) {
    add(columnRef(i), i, headerCells?.[i] || `Columna ${i + 1}`);
  }
  for (const op of layout.splits) {
    const base = headerCells?.[op.col] || byRef.get(columnRef(op.col))?.header || `Columna ${op.col + 1}`;
    for (let k = 1; k < (op.parts ?? 2); k++) {
      add(splitPartRef(op.col, k), null, `${base} (${k + 1})`, { of: op.col, part: k });
    }
  }
  // u2-02 split columns without a matching op still show up.
  for (const [ref, entry] of byRef) {
    if (columns.some((c) => c.ref === ref)) continue;
    if (typeof entry.split_of === 'number') {
      add(ref, null, entry.header || `Columna ${entry.split_of + 1} (2)`, {
        of: entry.split_of,
        part: entry.split_part ?? 1,
      });
    }
  }
  return columns;
}

/** Column map entry of a column as stored after an edit. */
export function columnEntry(column: StagingColumn): StagingColumnMapEntry {
  return {
    column_index: column.column_index,
    ...(column.split_of !== undefined ? { split_of: column.split_of, split_part: column.split_part ?? 1 } : {}),
    header: column.header,
    field: column.field,
    decided_by: column.decided_by,
    ...(column.movement ? { movement: column.movement } : {}),
    ...(column.relation ? { relation: column.relation } : {}),
  };
}

// ─── Mapping without AI (D20) ───────────────────────────────────────────────

export function normalizeHeader(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** «INC», «Impoconsumo (%)», «Impuesto al consumo», on the key of a title; «Total inc. impuestos» is «incluidos». */
export const CONSUMPTION_TAX = /\b(inc(?! (el )?(imp|impuestos?)\b)|impo ?consumo|imp consumo|impuesto (nacional )?al consumo)\b/;

const RATE_WORDS = 'tarifa|porcentaje|porc|tasa|impuestos?|imp|de|del|al|nacional|consumo|inc|impo|impoconsumo|iva|tax|vat|\\d+';
const RATE_TITLE = new RegExp(`^(?:(?:${RATE_WORDS})(?: |$))+$`);
const TAX_TITLE = new RegExp(`^(?:(?:${RATE_WORDS}|valor|vr|vlr|v|total|monto|importe|unitario|unit|cop|pesos|linea)(?: |$))+$`);
const IN_MONEY = /\$|\b(cop|pesos)\b/i;

/** A column with a tax, as a rate or in money: «Valor INC», never «Base INC» or «Precio inc. imp.». */
export function isTaxColumn(header: string, tax: 'inc' | 'iva'): boolean {
  const key = headerKey(header);
  if (!TAX_TITLE.test(key)) return false;
  return tax === 'inc' ? CONSUMPTION_TAX.test(key) && !/\biva\b/.test(key) : namesVat(header);
}

/** «Valor IVA», «Impuestos»: the lines have a tax that is not the one of consumption. */
function namesVat(header: string): boolean {
  const key = headerKey(header);
  if (/\biva\b/.test(key)) return true;
  if (CONSUMPTION_TAX.test(key)) return false;
  if (/^((valor|vr|vlr|porcentaje|tarifa) )?imp$/.test(key)) return true;
  return /\b(impuestos?|tax(es)?|vat)\b/.test(key) && !/\b(tipo|type|nombre|clase|base|con|sin|antes|inc|incl\w*)\b/.test(key);
}

const SALARY_TITLE = /\b(salario|sueldo)\b/;
const OTHER_SALARY = /\b(neto|liquido|anterior|previo|pagad[oa]|pagar|devengad[oa]|total|promedio|dia|diario|quincena(l)?|semana(l)?|hora|anual(es)?|integral(es)?|transporte|auxilios?|subsidios?|bonificacion(es)?|comision(es)?|prestaciones)\b/;
/** A salary that is not the base one of a month: what was paid, the one before, the one of a day or a year, or with something else added. */
export const isOtherSalary = (header: string): boolean => {
  const key = headerKey(header);
  return SALARY_TITLE.test(key) && OTHER_SALARY.test(key);
};
const TRADE_NAME = /\bnombre (comercial|(del? )?(establecimiento|negocio))\b/;
const PERSON_NAME = /\b(nombres?|cliente|razon social)\b/;
/** «Nombre», «Nombres», «Primer nombre», «Nombre(s)», «First name»: the first name, whoever the row is of. */
const GIVEN_NAME = /^(primer )?nombres?( s)?$|^((first|given) )?names?$/;
const ROW_PERSON = '(client[ea]|emplead[oa]|trabajador[a]?|colaborador[a]?|persona|tercero|soci[oa]|miembro|afiliad[oa]|asociad[oa]|paciente|estudiante|alumn[oa]|titular)';
/** «Nombres del cliente», «Nombre titular»: the first name too, unless another column has the whole one. */
const GIVEN_NAME_OF_ROW = new RegExp(`^(primer )?nombres?( s)? (del? )?(la )?${ROW_PERSON}$`);
const WHOLE_NAME = new RegExp(`\\bnombres?\\b.*\\bapellidos?\\b|\\bapellidos?\\b.*\\bnombres?\\b|\\bnombres? completos?\\b|\\bfull name\\b|^${ROW_PERSON}$`);
/** Somebody else of the row, whose name is never the one of the row. */
const SOMEBODY_ELSE_NAME =
  /\b(jefe|jefa|supervisor[a]?|vendedor[a]?|asesor[a]?|contacto|emergencia|referencia|referid[oa]|conyuge|espos[oa]|acudiente|codeudor[a]?|fiador[a]?|madre|padre|hij[oa]s?|responsable|gerente|cajer[oa]|meser[oa]|representante)\b/;
/** «Código cliente», «Tipo de cliente», «Cliente desde»: something of the person, never how they are called. */
const NOT_THE_NAME =
  /\b(codigos?|cod|ids?|tipos?|clases?|clasificacion|categorias?|grupos?|segmentos?|estados?|desde|fechas?|numeros?|nro|no|num|identificacion|documentos?|nit|cedula|saldos?|cupos?|zonas?|listas?|code|type|since)\b/;
const NAME_TITLE = /\b(nombres?|apellidos?|name)\b/;
const PERSON_NAME_FIELDS: ReadonlySet<string> = new Set(['first_name', 'last_name', 'full_name']);
/** «Nombre contacto» is nobody's phone. */
const NOT_A_NAME_FIELDS: ReadonlySet<string> = new Set(['phone', 'email', 'document_number']);

/** Whether a title with a name in it may take a field of a person: «Nombre del cargo», «Nombre vendedor» are not the name of the row. */
function takesPersonName(header: string, field: string, headers: readonly string[]): boolean {
  const key = headerKey(header);
  if (NOT_A_NAME_FIELDS.has(field)) return !/^(nombres?|apellidos?)\b/.test(key);
  if (!PERSON_NAME_FIELDS.has(field)) return true;
  if (NAME_TITLE.test(key) && SOMEBODY_ELSE_NAME.test(key)) return false;
  if (NOT_THE_NAME.test(key) && !NAME_TITLE.test(key) && !/\brazon social\b/.test(key)) return false;
  if (field !== 'first_name' || GIVEN_NAME.test(key)) return true;
  const others = headers.filter((h) => h !== header).map(headerKey);
  // «Nombre comercial» next to «Nombre cliente»: the other one is it.
  if (TRADE_NAME.test(key)) return !others.some((other) => PERSON_NAME.test(other) && !TRADE_NAME.test(other));
  return GIVEN_NAME_OF_ROW.test(key) && !others.some((other) => WHOLE_NAME.test(other));
}

/** Somebody who sells to the customer, or answers for them: their phone is not the one of the customer. */
const OF_ANOTHER_PERSON = /\b(vendedor[a]?|asesor[a]?|cobrador[a]?|cajer[oa]|supervisor[a]?|codeudor[a]?|fiador[a]?)\b/;
const IS_A_STATUS = /^(activ[oa]|inactiv[oa]|habilitad[oa]|deshabilitad[oa]|bloquead[oa]|suspendid[oa]|active|inactive)$/;
/** A column of a list of customers that is not what its words say: «Correo vendedor», or «Estado» with «Activo». */
export function isNotOfCustomer(header: string, field: string, cells: readonly string[]): boolean {
  if (NOT_A_NAME_FIELDS.has(field)) return OF_ANOTHER_PERSON.test(headerKey(header));
  return field === 'state' && cells.some((cell) => IS_A_STATUS.test(headerKey(cell)));
}

/** «Código categoría», «Cód. marca»: the code of the other system, neither its name nor the one of the product. */
const CODE_OF_A_GROUP = /^(codigo|cod|id) (del? )?(la )?(categorias?|lineas?|grupos?|familias?|marcas?)$/;
const GROUP_CODE_FIELDS: ReadonlySet<string> = new Set(['sku', 'category_names', 'brand_name']);

/** «Stock mínimo», «Cantidad máxima», «Punto de reorden»: a limit, never how many there are. */
const STOCK_LIMIT = /\b(minim[oa]s?|maxim[oa]s?|min|max|reorden|reposicion|seguridad)\b/;
const COUNT_FIELDS: ReadonlySet<string> = new Set(['stock_quantity', 'quantity']);
/** Fields of money or of how many. */
const FIGURE_FIELD = /(^|_)(price|cost|amount|quantity|balance|total|salary|weight)(_|$)/;
export const PHONE_TITLE = /\b(telefonos?|tel|tlf|tfno|celular(es)?|cel|movil|whatsapp|phone|mobile)\b/;

/**
 * Whether a column may be the rate of a purchase. One of the consumption tax is
 * only when its title says a rate («Valor INC» is money) and no other column of
 * the table names the VAT, whatever field that one took: the line would travel
 * with the INC alone and nobody would say that its VAT is missing (u5-50).
 * One with the unit of each row is neither a size nor a kind of product
 * (u5-55); `cells`: the ones of the column, which tell it when it is «Medida».
 */
export function takesColumn(header: string, field: string, headers: readonly string[], cells: readonly string[] = []): boolean {
  if (neverTakes(header, field) || isUnitNotField(header, field, cells)) return false;
  if (!takesPersonName(header, field, headers)) return false;
  const key = headerKey(header);
  // «Fecha última compra» is a day: never the cost, the price nor how many there are.
  if (FIGURE_FIELD.test(field) && /^(fecha|date|dia)\b/.test(key)) return false;
  // «Precio proveedor» is money, not how the supplier is called.
  if (field === 'name' && /^(precio|costo|valor)\b.*\b(proveedor(es)?|supplier)\b/.test(key)) return false;
  // «Contacto» may be who answers: next to «Teléfono», or with names below, it is no phone.
  if (field === 'phone' && /^(persona (de )?)?contacto$/.test(key) && (headers.some((h) => h !== header && PHONE_TITLE.test(headerKey(h))) || cells.some((cell) => /\p{L}{2}/u.test(cell) && !/\d/.test(cell)))) return false;
  if (COUNT_FIELDS.has(field) && STOCK_LIMIT.test(headerKey(header))) return false;
  // «Salario anterior» next to «Salario actual»: the other one is it.
  if (field === 'base_salary' && isOtherSalary(header)) return !headers.some((h) => SALARY_TITLE.test(headerKey(h)) && !isOtherSalary(h));
  if (GROUP_CODE_FIELDS.has(field) && CODE_OF_A_GROUP.test(headerKey(header))) return false;
  // «Cuenta contable» is of the books, not of a bank.
  if (field === 'bank_account_number' && /\b(contables?|puc)\b/.test(headerKey(header))) return false;
  // «Fecha contrato» is a day, not a kind of contract.
  if (field === 'contract_type' && /\bfecha\b/.test(headerKey(header))) return false;
  if (field !== 'tax_rate') return true;
  if (/\biva\b/.test(key) || !/\b(inc|impo ?consumo|consumo)\b/.test(key)) return true;
  return CONSUMPTION_TAX.test(key) && RATE_TITLE.test(key) && !IN_MONEY.test(header) && !headers.some(namesVat);
}

/**
 * Deterministic mapping by the field's key, label and synonyms (rule level,
 * no AI): used when a layout op gives a raw table its headers. A field is
 * used once; columns the person already mapped keep their field. `cells`: some
 * of each column, by its ref.
 */
export function autoMapColumns(columns: StagingColumn[], fields: readonly FieldSpec[], cells?: ReadonlyMap<string, readonly string[]>): StagingColumn[] {
  const used = new Set(columns.map((c) => c.field).filter((f): f is string => !!f));
  const headers = columns.map((c) => c.header);
  return columns.map((column) => {
    if (column.field) return column;
    const header = titleKey(column.header);
    if (!header) return column;
    const match = fields.find(
      (f) =>
        !used.has(f.key) &&
        [f.key, f.label, ...(f.synonyms ?? [])].some((name) => titleKey(name.replace(/_/g, ' ')) === header) &&
        takesColumn(column.header, f.key, headers, cells?.get(column.ref)),
    );
    if (!match) return column;
    used.add(match.key);
    return { ...column, field: match.key, decided_by: 'rule' };
  });
}

/** What a field expects of its cell: decides if it takes the reading or the text of the file. */
export type FieldReading = Pick<FieldSpec, 'type' | 'unit'>;

export function fieldReadings(
  fields: readonly Pick<FieldSpec, 'key' | 'type' | 'unit'>[],
): ReadonlyMap<string, FieldReading> {
  return new Map(fields.map((f) => [f.key, { type: f.type, ...(f.unit ? { unit: f.unit } : {}) }]));
}

const FIGURE_TYPES: readonly FieldSpecType[] = ['number', 'money', 'percent', 'integer'];
const READ_TYPES: readonly FieldSpecType[] = [...FIGURE_TYPES, 'date', 'phone', 'document'];

/** Refs of the columns that go to a quantity, money, cost, weight or percent field. */
export function figureRefs(
  columns: readonly Pick<StagingColumn, 'ref' | 'field'>[],
  fields: ReadonlyMap<string, FieldReading>,
): ReadonlySet<string> {
  return new Set(
    columns.flatMap(({ ref, field }) => {
      const type = field ? fields.get(field)?.type : undefined;
      return type && FIGURE_TYPES.includes(type) ? [ref] : [];
    }),
  );
}

/** What the cells of a column of figures say of its decimals, whatever kind of column the analysis took it for. */
export class ColumnDecimals {
  private readonly uses = new Set<SeparatorUse>();
  private readonly separators = new Set<',' | '.'>();
  private unread = false;

  /** `said`: the text of the file; `read`: the one of the staging (the same when nobody read it). */
  add(said: string, read: string): void {
    const [figure] = figureAndUnit(said);
    if (parseNumberCell(figure) === null) return;
    const uses = separatorUsesOf(said);
    for (const use of uses) this.uses.add(use);
    if (said === read && uses.some((use) => use.endsWith('three'))) {
      this.unread = true;
      return;
    }
    const comma = parseCommaDecimalNumber(figure);
    const dot = parseRenderedNumber(figure);
    if (comma === dot) return;
    const value = parseNumberCell(figureAndUnit(read)[0]);
    if (value !== null && value === comma) this.separators.add(',');
    else if (value !== null && value === dot) this.separators.add('.');
  }

  /** Some «12,000» would load as thousands and nothing in the column says it is. */
  get doubt(): boolean {
    return this.unread && decimalReading(this.uses) !== null;
  }

  /** The only decimal separator its figures were read with, if any. */
  get separator(): ',' | '.' | null {
    return !this.doubt && this.separators.size === 1 ? [...this.separators][0] : null;
  }
}

/**
 * The columns of figures nobody answered about, to be filled with `addDecimals`.
 * Not the parts of a split: their text is not the one of the file.
 */
export function openDecimals(figures: ReadonlySet<string>, layout: CompiledLayout): Map<string, ColumnDecimals> {
  const taken = new Set([...layout.splits, ...layout.parses.filter((op) => op.decimal)].map((op) => columnRef(op.col)));
  return new Map([...figures].filter((ref) => /^\d+$/.test(ref) && !taken.has(ref)).map((ref) => [ref, new ColumnDecimals()]));
}

export function addDecimals(columns: ReadonlyMap<string, ColumnDecimals>, rowRef: string, raw: StagingRaw, layout: CompiledLayout): void {
  if (columns.size === 0 || layout.dropped.has(rowRef) || layout.headerRowRef === rowRef) return;
  const said = fileCells(raw, layout);
  const read = applyStructural(raw.cells, layout);
  const native = new Set((raw.native ?? []).map((ref) => columnRef(mergedColumn(Number(ref), layout))));
  for (const [ref, decimals] of columns) {
    if (said[Number(ref)] && !native.has(ref)) decimals.add(said[Number(ref)], read[Number(ref)] ?? '');
  }
}

/**
 * The text of a cell for the field its column goes to. A figure, a date, a
 * phone or a document takes the reading; any other field («10-02-01» may be
 * a product code, «500 ml» a description) takes what the file says. So does
 * a field whose cell was read as something else: the kind of a column with an
 * unknown header is only a guess.
 * `written`: see `writtenTexts`.
 */
export function cellForField(value: string, field: FieldReading | undefined, written: string | undefined): string {
  if (written === undefined || !field) return value;
  const misread =
    (field.type !== 'phone' && value.startsWith('+')) || (field.type !== 'date' && isDateText(value));
  return READ_TYPES.includes(field.type) && !misread ? value : written;
}

/**
 * The figure of a cell as every handler reads it: «$ 1.234,50» → «1234.5»,
 * with the same parser the load uses. Its unit goes only when it is the one of
 * the field («2,5 kg» in a weight, «12 und» in a count). Plain numbers and
 * what is not a figure («500 g» in kilos) stay as they are: the handler
 * reports the latter.
 */
function figureText(text: string, field: FieldReading): string {
  if (isDashZero(text)) return '0';
  const unit = field.unit ?? (field.type === 'number' || field.type === 'integer' ? 'und' : null);
  const figure = unit && parseQuantityCell(text)?.unit === unit ? text.replace(/[^\d]+$/, '') : text;
  const value = parseNumberCell(figure);
  // «0.500» is a plain number, but the load would read it as thousands.
  const plain = value === null || (Number(figure) === value && parseMoneyCell(figure) === value);
  return plain ? figure : canonicalNumberText(value);
}

/** Kilograms in one of each unit a weight column may be in. */
const KILOS: Readonly<Record<string, number>> = { kg: 1, g: 0.001, mg: 0.000001, lb: 0.45359237, oz: 0.028349523125 };
const ENGLISH_WEIGHTS: Readonly<Record<string, string>> = { gram: 'g', grams: 'g', pound: 'lb', pounds: 'lb', ounce: 'oz', ounces: 'oz' };

/** Unit of weight the title of a column says («Peso (g)», «Peso en libras»); `kg` when it says none or several. */
function weightUnitOf(header: string): string {
  const units = new Set(headerKey(header).split(' ').map((word) => ENGLISH_WEIGHTS[word] ?? unitOf(word)).filter((unit): unit is string => !!unit && unit in KILOS));
  return units.size === 1 ? [...units][0] : 'kg';
}

/**
 * A weight in kilograms, as Vendix keeps it, from a column in another unit:
 * 1500 under «Peso (g)» is 1.5. A cell that says another unit than its title
 * stays as it is: the handler reports it.
 */
function kilosText(text: string, unit: string, field: FieldReading): string {
  const own = parseQuantityCell(text)?.unit;
  if (own && own !== unit) return figureText(text, field);
  const figure = figureText(own ? text.replace(/[^\d]+$/, '') : text, field);
  const value = figure.trim() === '' ? NaN : Number(figure);
  return Number.isFinite(value) ? canonicalNumberText(Number((value * KILOS[unit]).toFixed(6))) : figure;
}

/**
 * «-» is zero in a new record, but over what the store already has it may be
 * «no contado» or «sin dato»: in a count, or in the prices of «Actualizar»,
 * the row asks for the figure instead of leaving it in 0.
 */
function dashIsUnknown(field: string, type: FieldSpecType, movement: string | null | undefined): boolean {
  if (movement === 'stock_count') return field === 'quantity' || field === 'stock_quantity';
  return type === 'money' && (movement === 'update' || movement === 'price_update');
}

/**
 * Field-keyed data of a row: what `validateRows` checks and the load writes.
 * `fields`: what each field expects (`fieldReadings`). `written`: see
 * `writtenTexts`. `movement`: the one of the table, for {@link dashIsUnknown}.
 */
export function rowData(
  values: Record<string, string>,
  columns: readonly (Pick<StagingColumn, 'ref' | 'field'> & Partial<Pick<StagingColumn, 'header' | 'movement'>>)[],
  fields: ReadonlyMap<string, FieldReading> = new Map(),
  written: Readonly<Record<string, string>> = {},
  movement?: string | null,
): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const { ref, field, header, movement: own } of columns) {
    if (!field || !values[ref] || data[field] !== undefined) continue;
    const reading = fields.get(field);
    const text = cellForField(values[ref], reading, written[ref]);
    if (!reading || !FIGURE_TYPES.includes(reading.type) || (isDashZero(text) && dashIsUnknown(field, reading.type, own ?? movement))) {
      data[field] = text;
      continue;
    }
    const unit = reading.unit === 'kg' && header ? weightUnitOf(header) : 'kg';
    data[field] = unit === 'kg' ? figureText(text, reading) : kilosText(text, unit, reading);
  }
  return data;
}

/** The formula of a cell failed in the file. */
export const SHEET_ERROR_CODE = 'sheet_error';

/** The cells without the ones whose formula failed: «#N/A» is no name, no SKU and no figure. */
export const withoutSheetErrors = (values: Readonly<Record<string, string>>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).map(([ref, text]) => [ref, sheetErrorIn(text) ? '' : text]));

/**
 * The fields of a row whose cell has an error of the sheet («#N/A»): it would
 * load as empty and nobody would know. `values`: see {@link layoutRow}, so the
 * person can write the value or leave the cell empty.
 */
export function sheetErrorIssues(
  values: Readonly<Record<string, string>> | null,
  columns: readonly (Pick<StagingColumn, 'ref' | 'field'> & Partial<Pick<StagingColumn, 'header'>>)[],
): ImportRowIssue[] {
  const out: ImportRowIssue[] = [];
  const seen = new Set<string>();
  for (const { ref, field, header } of values ? columns : []) {
    const text = values![ref];
    if (!field || !text || seen.has(field)) continue;
    seen.add(field);
    const error = sheetErrorIn(text);
    if (error) out.push({ field, code: SHEET_ERROR_CODE, message: `${header ? `«${header}»` : 'La celda'} trae un error de la hoja de cálculo («${error}»). Escribe el valor o deja la celda vacía si no lo tienes.`, severity: 'error' });
  }
  return out;
}

/** The figure is in another currency than the store: its value is unknown here. */
export const FOREIGN_CURRENCY_CODE = 'foreign_currency';
const CURRENCY_NAMES: Readonly<Record<string, string>> = { USD: 'dólares', EUR: 'euros', COP: 'pesos' };

/**
 * «US$ 25.50» under «Precio» would load as 25,50 of the currency of the store.
 * `written`: see {@link writtenTexts}. A row that says its currency in another
 * column explains itself.
 */
export function foreignMoneyIssues(
  values: Readonly<Record<string, string>> | null,
  written: Readonly<Record<string, string>>,
  columns: readonly (Pick<StagingColumn, 'ref' | 'field'> & Partial<Pick<StagingColumn, 'header'>>)[],
  fields: ReadonlyMap<string, FieldReading>,
  currency: string,
): ImportRowIssue[] {
  if (!values || columns.some(({ field }) => field === 'currency')) return [];
  const seen = new Set<string>();
  return columns.flatMap(({ ref, field, header }): ImportRowIssue[] => {
    const shown = written[ref] ?? values[ref];
    if (!field || !shown || fields.get(field)?.type !== 'money' || seen.has(field)) return [];
    seen.add(field);
    const other = foreignCurrencyOf(shown, currency);
    if (!other) return [];
    const own = CURRENCY_NAMES[currency] ?? currency;
    return [{ field, code: FOREIGN_CURRENCY_CODE, message: `${header ? `«${header}»` : 'La celda'} dice «${shown}», en ${CURRENCY_NAMES[other]}, y tu tienda maneja ${own}. Escribe el valor en ${own}.`, severity: 'error' }];
  });
}

/** What a cell shows is not what it stores: the person has to know which one is loaded. */
export const SHOWN_NUMBER_CODE = 'number_shown_differs';

/** Less than this is not even saved: «1.234,57» for 1234,567 says the same money. */
const SAME_MONEY = 0.005;

/**
 * Figures of a row that load another number than the one the sheet shows: the
 * format of the cell hides its decimals or its sign, or a text says «-» for zero.
 * Also a count merged over several rows, which stays in the first one.
 */
export function shownNumberNotices(
  raw: StagingRaw,
  layout: CompiledLayout,
  columns: readonly (Pick<StagingColumn, 'ref' | 'field'> & Partial<Pick<StagingColumn, 'header' | 'movement'>>)[],
  fields: ReadonlyMap<string, FieldReading>,
  movement?: string | null,
): ImportRowIssue[] {
  if (layout.merges.length) return [];
  const out: ImportRowIssue[] = [];
  const seen = new Set<string>();
  for (const { ref, field, header, movement: own } of columns) {
    const type = field ? fields.get(field)?.type : undefined;
    const stored = raw.cells[Number(ref)];
    const merged = !!raw.merged?.includes(ref);
    if (!field || (!stored && !merged) || !type || !FIGURE_TYPES.includes(type) || seen.has(field)) continue;
    seen.add(field);
    if (raw.edits?.[ref] !== undefined || layout.splits.some((op) => columnRef(op.col) === ref)) continue;
    const shown = raw.file?.[ref] ?? stored;
    const notice = (message: string) => out.push({ field, code: SHOWN_NUMBER_CODE, message, severity: 'warning' });
    const where = header ? `«${header}»` : 'La celda';
    if (merged) {
      notice(
        stored
          ? `${where} es una celda combinada con las filas de abajo: «${shown}» se carga solo en esta. Si se reparte, escribe cuánto es de cada una.`
          : `${where} es una celda combinada y su cifra quedó en la primera fila. Escribe aquí cuánto es de esta.`,
      );
    }
    if (!stored) continue;
    if (!raw.native?.includes(ref)) {
      if (isDashZero(shown)) {
        notice(
          dashIsUnknown(field, type, own ?? movement)
            ? `${where} dice «${shown}» y no sabemos si es cero o si no hay dato. Escribe la cifra (0 si es cero) o excluye la fila.`
            : `${where} dice «${shown}»: se carga como 0. Si no es cero, corrígelo.`,
        );
      }
      continue;
    }
    const value = parseNumberCell(figureAndUnit(stored)[0]);
    if (value === null || isDashZero(shown)) continue;
    const [figure] = figureAndUnit(shown);
    const room = type === 'money' ? SAME_MONEY : Math.abs(value) * 1e-9;
    const readings = [parseRenderedNumber(figure), parseCommaDecimalNumber(figure), parseNumberCell(figure)];
    if (readings.some((reading) => reading !== null && Math.abs(reading - value) <= room)) continue;
    const text = value.toLocaleString('es-CO', { maximumFractionDigits: 6 });
    notice(`${where} muestra «${shown}», pero el archivo guarda ${text}: se carga ${text}.`);
  }
  return out;
}

/** Separator of the parts of a composite match key (accepted by Postgres `text` and `jsonb`). */
export const MATCH_KEY_SEPARATOR = '\u001f';

/** Key of a row that repeats no other, whatever the match keys of its target say. */
export const IMPORT_NEVER_REPEATS = '';

/** Normalized in-file key of a row: first complete match key of the target. */
export function matchKeyOf(
  data: Record<string, unknown>,
  matchKeys: readonly (readonly string[])[],
): string | null {
  for (const key of matchKeys) {
    const parts = key.map((field) => {
      const v = data[field];
      // Control characters never reach the key: the parts are joined with
      // U+001F (unit separator). Never U+0000: Postgres rejects it in both
      // `text` and `jsonb` (a composite key would turn into a 500).
      return v === undefined || v === null ? '' : String(v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().toLowerCase();
    });
    if (parts.every((p) => p !== '')) return parts.join(MATCH_KEY_SEPARATOR).slice(0, 200);
  }
  return null;
}

export function readRaw(value: unknown): StagingRaw {
  if (value && typeof value === 'object' && Array.isArray((value as StagingRaw).cells)) {
    const raw = value as StagingRaw;
    return { ...raw, cells: raw.cells.map((c) => cellText(c)) };
  }
  if (Array.isArray(value)) return { cells: value.map((c) => cellText(c)) };
  return { cells: [] };
}
