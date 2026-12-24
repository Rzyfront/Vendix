import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type { FieldSpec } from '../contracts/imports-contract';
import {
  cellText,
  isNumericText,
  parseCommaDecimalNumber,
  parseDateCell,
  parseNumberCell,
  parseRenderedNumber,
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

function splitValue(value: string, separator: LayoutSeparator): string[] {
  if (!value) return [value];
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
  const text = String(value);
  return /^[-+]?\d+\.\d{3}$/.test(text) ? `${text}0` : text;
}

/**
 * A figure written with that decimal separator, as plain text: «$ 1.234,50»
 * with a comma → «1234.50». `null` when the text cannot be read that way
 * («1.5» or «1,234.50» with a comma): the separator says nothing about it.
 */
function decimalText(text: string, decimal: ',' | '.'): string | null {
  const value = decimal === ',' ? parseCommaDecimalNumber(text) : parseRenderedNumber(text);
  if (value === null) return null;
  const digits = text.replace(/[^\d.,]/g, '');
  const plain = decimal === ',' ? digits.replace(/\./g, '').replace(',', '.') : digits.replace(/,/g, '');
  return canonicalNumberText(value < 0 ? `-${plain}` : plain);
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
    const [, figure, unit] = /^(.*\d)(\s*[a-záéíóú][a-záéíóú.]*)$/i.exec(said) ?? [said, said, ''];
    const read = decimalText(figure, op.decimal);
    // A cell already read as a figure lost its unit («1.250 kg» → 1250).
    if (read !== null) text = isNumericText(text) ? read : `${read}${unit}`;
  }
  if (op.date_order) {
    const iso = parseDateCell(text, op.date_order);
    if (iso) text = iso;
  }
  return text;
}

/**
 * Column values of one row after the layout and the person's edits, keyed by
 * column ref. `null` when the layout removes the row (header or dropped).
 */
export function layoutRow(
  rowRef: string,
  raw: StagingRaw,
  layout: CompiledLayout,
): Record<string, string> | null {
  if (layout.dropped.has(rowRef) || layout.headerRowRef === rowRef) return null;
  const base = applyStructural(raw.cells ?? [], layout);
  const values: Record<string, string> = {};
  base.forEach((v, i) => {
    values[columnRef(i)] = v;
  });
  for (const op of layout.splits) {
    const parts = splitValue(base[op.col] ?? '', op.separator);
    const total = Math.max(op.parts ?? parts.length, parts.length);
    values[columnRef(op.col)] = parts[0] ?? '';
    for (let k = 1; k < total; k++) values[splitPartRef(op.col, k)] = parts[k] ?? '';
  }
  for (const op of layout.parses) {
    const ref = columnRef(op.col);
    if (values[ref] === undefined) continue;
    // A merge or a split leaves another text in the column.
    const whole = !layout.merges.length && !layout.splits.some((s) => s.col === op.col);
    values[ref] = parseValue(values[ref], op, whole ? raw.file?.[ref] : undefined);
  }
  for (const [ref, value] of Object.entries(raw.edits ?? {})) values[ref] = value;
  return values;
}

/**
 * Text of the file behind each decimal figure of the row, by column ref:
 * «0.375» where the staging keeps «0.3750». Only where nobody changed the
 * cell (edits, layout). A text field loads this one: «0.375» may be a caliber.
 */
export function writtenFigures(raw: StagingRaw, layout: CompiledLayout): Record<string, string> {
  const out: Record<string, string> = {};
  if (layout.merges.length) return out;
  for (const [ref, file] of Object.entries(raw.file ?? {})) {
    const col = Number(ref);
    if (raw.edits?.[ref] !== undefined || [...layout.splits, ...layout.parses].some((op) => op.col === col)) continue;
    if (/^-?\d+\.\d+$/.test(raw.cells[col] ?? '') && isNumericText(file)) out[ref] = file;
  }
  return out;
}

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
  const match = /^(~?)(\d+)(\.\d+)?$/.exec(ref);
  const index = match ? at.get(Number(match[2])) : undefined;
  return match && index !== undefined ? `${match[1]}${index}${match[3] ?? ''}` : null;
}

// ─── Columns of a table ─────────────────────────────────────────────────────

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

/**
 * Deterministic mapping by the field's key, label and synonyms (rule level,
 * no AI): used when a layout op gives a raw table its headers. A field is
 * used once; columns the person already mapped keep their field.
 */
export function autoMapColumns(columns: StagingColumn[], fields: readonly FieldSpec[]): StagingColumn[] {
  const used = new Set(columns.map((c) => c.field).filter((f): f is string => !!f));
  return columns.map((column) => {
    if (column.field) return column;
    const header = normalizeHeader(column.header);
    if (!header) return column;
    const match = fields.find(
      (f) =>
        !used.has(f.key) &&
        [f.key, f.label, ...(f.synonyms ?? [])].some((name) => normalizeHeader(name) === header),
    );
    if (!match) return column;
    used.add(match.key);
    return { ...column, field: match.key, decided_by: 'rule' };
  });
}

const NUMERIC_FIELD_TYPES: readonly string[] = ['number', 'money', 'percent', 'integer'];

/** Fields of a target that hold a figure. */
export function numericFields(fields: readonly Pick<FieldSpec, 'key' | 'type'>[]): ReadonlySet<string> {
  return new Set(fields.filter((f) => NUMERIC_FIELD_TYPES.includes(f.type)).map((f) => f.key));
}

/**
 * The figure of a cell as every handler reads it: «$ 1.234,50» → «1234.5»,
 * with the same parser the load uses. Plain numbers and what is not a
 * figure stay as they are (the handler reports the latter).
 */
function figureText(text: string): string {
  const value = parseNumberCell(text);
  return value === null || Number(text) === value ? text : canonicalNumberText(value);
}

/**
 * Field-keyed data of a row: what `validateRows` checks and the load writes.
 * `numeric`: fields that hold a figure. The cell keeps the text of the file
 * («10.500» may be a code) until a numeric field makes it a number.
 * `written`: see `writtenFigures`.
 */
export function rowData(
  values: Record<string, string>,
  columns: readonly Pick<StagingColumn, 'ref' | 'field'>[],
  numeric: ReadonlySet<string> = new Set(),
  written: Readonly<Record<string, string>> = {},
): Record<string, unknown> {
  const data: Record<string, unknown> = {};
  for (const column of columns) {
    if (!column.field) continue;
    const value = values[column.ref];
    if (value === undefined || value === '') continue;
    if (data[column.field] === undefined) data[column.field] = numeric.has(column.field) ? figureText(value) : (written[column.ref] ?? value);
  }
  return data;
}

/** Separator of the parts of a composite match key (accepted by Postgres `text` and `jsonb`). */
export const MATCH_KEY_SEPARATOR = '\u001f';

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
