import type { ImportLayoutOp, ImportLayoutSeparator } from '../../../services/review.api';

/** Longest text that separates two data (the server refuses more). */
export const IMPORT_SEPARATOR_MAX = 10;

/** Place of a column of the file («3»); `null` for a part of a split one («~3») or data taken from another cell. */
export const importColumnIndex = (ref: string): number | null => (/^\d+$/.test(ref) ? Number(ref) : null);

/**
 * The adjustments of a table with one more. `PATCH …/layout` takes the whole
 * list, with `split` and `parse` counted after the joins: joining two columns
 * moves back the ones after them, and what was split there no longer applies.
 */
export function importAddLayoutOp(ops: readonly ImportLayoutOp[], op: ImportLayoutOp): ImportLayoutOp[] {
  switch (op.op) {
    case 'merge': {
      const [first, second] = op.cols;
      const kept = ops.flatMap((entry): ImportLayoutOp[] => {
        if (entry.op !== 'split' && entry.op !== 'parse') return [entry];
        if (entry.col === first || entry.col === second) return [];
        return [entry.col > second ? { ...entry, col: entry.col - 1 } : entry];
      });
      return [...kept, op];
    }
    case 'split':
      return [...ops.filter((entry) => !(entry.op === 'split' && entry.col === op.col)), op];
    case 'parse':
      return [...ops.filter((entry) => !(entry.op === 'parse' && entry.col === op.col)), op];
    case 'header_row':
      return [...ops.filter((entry) => entry.op !== 'header_row'), op];
    case 'drop_rows': {
      const before = ops.flatMap((entry) => (entry.op === 'drop_rows' ? entry.row_refs : []));
      return [
        ...ops.filter((entry) => entry.op !== 'drop_rows'),
        { op: 'drop_rows', row_refs: [...new Set([...before, ...op.row_refs])] },
      ];
    }
  }
}

/** A value parted as the server will do it: a text separates without telling capitals. */
export function importSplitPreview(value: string, separator: ImportLayoutSeparator): string[] {
  if (!value) return [value];
  if (separator === '  ') return value.split(/\s{2,}/).map((part) => part.trim());
  const by =
    typeof separator === 'string'
      ? separator
      : separator.text && new RegExp(separator.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  return by ? value.split(by).map((part) => part.trim()) : [value];
}
