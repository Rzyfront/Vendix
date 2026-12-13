/**
 * D8 · `ClassifierPayloadBuilder` (plan §3.4): the ONLY way to produce what
 * the external classifier (K) receives.
 *
 * 1. Headers: normalized (stage 3) and masked by value like a cell
 *    («Ventas juan@x.co» → «Ventas [EMAIL]»).
 * 2. Sample: the first `CLASSIFIER_SAMPLE_ROWS` (5) NON-EMPTY rows after the
 *    headers, never a totals row; every cell cut to 80 characters.
 * 3. By column: a column whose semantic type is personal (person name, first
 *    or last name, e-mail, phone, document, address) or where ≥ 30 % of the
 *    cells are person names is replaced whole (`masked_columns`).
 * 4. By value, in every other cell (`maskClassifierCell`).
 * 6. K markers only: irreversible, no `#` anywhere in the payload.
 * 8. In doubt, mask.
 * 9. The classifier client accepts only a payload built here: it is deep
 *    frozen and registered in a private `WeakSet` that a copy, a cast or a
 *    hand-built object never enters (`isBuiltClassifierPayload`).
 * 12. What goes out is exactly `serializeClassifierPayload(payload)`; the
 *    cascade (u2-02) stores that payload, already masked, in
 *    `import_tables.classifier_payload` and its `classifierPayloadSha256` in
 *    `audit_logs.metadata`; u2-11 sets the column to `NULL` at
 *    `min(undo_until, created_at + 7 d)` and only the hash remains (D15).
 *
 * Pure and deterministic: no I/O, no AI, no clock.
 */
import { createHash } from 'crypto';
import { CLASSIFIER_SAMPLE_ROWS } from '../contracts/import-decisions';
import type {
  ClassifierPayload,
  TypedQuestion,
} from '../contracts/import-target-handler.types';
import type {
  NormalizedColumn,
  NormalizedRow,
  NormalizedTable,
} from '../normalize/normalize.types';
import {
  CLASSIFIER_CELL_MAX_CHARS,
  classifierColumnMask,
  finishClassifierText,
  isPersonalColumn,
  maskClassifierCell,
  maskClassifierText,
} from './masker';

/** What the builder reads: the normalized table and the typed questions. */
export interface ClassifierPayloadInput {
  /** Id of the table in the run; masked like free text before it goes out. */
  table_id: string;
  table: Pick<NormalizedTable, 'columns' | 'rows'>;
  /** Every question of the table, in one call (§3.3). */
  questions: readonly TypedQuestion[];
}

/** Rows counted to decide the ≥ 30 % name rule of a column. */
const NAME_RATIO_SAMPLE_ROWS = 200;

/** «Total», «Subtotal», «Gran total», «Totales»: never in the sample. */
const TOTAL_LABEL = /^\s*(gran\s+)?(sub)?totale?s?\b/i;

const built = new WeakSet<object>();

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>))
      deepFreeze(child);
  }
  return value;
}

function isEmptyRow(row: NormalizedRow): boolean {
  return row.cells.every((cell) => !(cell?.raw ?? '').trim());
}

function isTotalRow(row: NormalizedRow): boolean {
  const first = row.cells.find((cell) => (cell?.raw ?? '').trim());
  return !!first && TOTAL_LABEL.test(first.raw);
}

function maskHeader(column: NormalizedColumn): string {
  return finishClassifierText(maskClassifierText(column.header.trim()));
}

/**
 * Builds the masked payload of one table. The result is deep frozen and is
 * the only kind of object `ClassifierClientService.askPayload` sends.
 */
export function buildClassifierPayload(
  input: ClassifierPayloadInput,
): ClassifierPayload {
  const { columns, rows } = input.table;
  const masked = columns
    .filter((column) => isPersonalColumn(column, rows, NAME_RATIO_SAMPLE_ROWS))
    .map((column) => column.index)
    .sort((a, b) => a - b);
  const maskedSet = new Set(masked);

  const sample: string[][] = [];
  for (const row of rows) {
    if (sample.length >= CLASSIFIER_SAMPLE_ROWS) break;
    if (isEmptyRow(row) || isTotalRow(row)) continue;
    sample.push(
      columns.map((column) => {
        const raw = row.cells[column.index]?.raw ?? '';
        if (!maskedSet.has(column.index))
          return maskClassifierCell(raw, column.semantic);
        // A name-ratio column (not personal by type) masks as names.
        const semantic = column.personal ? column.semantic : 'person_name';
        return classifierColumnMask(raw, semantic);
      }),
    );
  }

  const payload: ClassifierPayload = {
    table_id: finishClassifierText(maskClassifierText(input.table_id)),
    headers: columns.map(maskHeader),
    sample,
    masked_columns: masked,
    questions: input.questions.map((q) => ({
      id: q.id,
      kind: q.kind,
      ...(q.column !== undefined ? { column: q.column } : {}),
      options: q.options.map((option) =>
        finishClassifierText(maskClassifierText(option), CLASSIFIER_CELL_MAX_CHARS),
      ),
    })),
  };
  deepFreeze(payload);
  built.add(payload);
  return payload;
}

/** Injectable face of `buildClassifierPayload` (same behavior). */
export class ClassifierPayloadBuilder {
  build(input: ClassifierPayloadInput): ClassifierPayload {
    return buildClassifierPayload(input);
  }
}

/** Rule 9 for the app texts of a K call (instructions, criteria). */
export { isClassifierSafeText } from './masker';

/** `true` only for the very object `buildClassifierPayload` returned. */
export function isBuiltClassifierPayload(
  payload: unknown,
): payload is ClassifierPayload {
  return !!payload && typeof payload === 'object' && built.has(payload);
}

/**
 * The exact text K receives (and the bytes the hash covers): fixed key
 * order, no whitespace.
 */
export function serializeClassifierPayload(payload: ClassifierPayload): string {
  return JSON.stringify({
    table_id: payload.table_id,
    headers: payload.headers,
    sample: payload.sample,
    masked_columns: payload.masked_columns,
    questions: payload.questions.map((q) => ({
      id: q.id,
      kind: q.kind,
      ...(q.column !== undefined ? { column: q.column } : {}),
      options: q.options,
    })),
  });
}

/** sha256 (hex) of `serializeClassifierPayload`: the trace kept after D15. */
export function classifierPayloadSha256(payload: ClassifierPayload): string {
  return createHash('sha256')
    .update(serializeClassifierPayload(payload))
    .digest('hex');
}
