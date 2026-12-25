import type { NormalizedTable } from './normalize.types';

/** Why a row the file brought is not a record (§18.1 `discarded`). */
export type ImportRowDiscardReason =
  | 'blank'
  | 'total'
  | 'footer'
  | 'repeated_header';

/**
 * `import_tables.row_ledger` (§18.1): the rows a table brought and the ones
 * that are not records. Row numbers and reasons only, never a value.
 */
export interface ImportRowLedger {
  /** Rows after the header, up to the last one with a value. */
  received: number;
  /** 1-based rows of the file; `null` when nothing was received. */
  first_row: number | null;
  last_row: number | null;
  /** Consecutive rows with the same reason, in file order. */
  discarded: { from: number; to: number; reason: ImportRowDiscardReason }[];
  /**
   * Rows between the first and the last one that count in the other part of
   * «Dividir en 2» (u2-10), never here. Only in a divided import.
   */
  other_part?: { from: number; to: number }[];
}

/** The rows of a table that reached the analysis. */
export interface ImportHandedRows {
  count: number;
  /** Numbers of the first and the last one (0 without rows). */
  first: number;
  last: number;
}

/**
 * The ledger of a normalized table. The rows that reached the analysis are
 * counted by whoever received them, not by the normalizer.
 */
export function rowLedgerOf(
  table: Pick<NormalizedTable, 'skipped'>,
  rows: ImportHandedRows,
): ImportRowLedger {
  const ledger: ImportRowLedger = {
    received: rows.count,
    first_row: rows.count ? rows.first : null,
    last_row: rows.count ? rows.last : null,
    discarded: [],
  };
  for (const { row_number, reason } of table.skipped) {
    // What is above the header was never one of its rows.
    if (reason === 'title') continue;
    ledger.received++;
    ledger.first_row = Math.min(ledger.first_row ?? row_number, row_number);
    ledger.last_row = Math.max(ledger.last_row ?? row_number, row_number);
    const open = ledger.discarded[ledger.discarded.length - 1];
    if (open && open.reason === reason && open.to === row_number - 1)
      open.to = row_number;
    else ledger.discarded.push({ from: row_number, to: row_number, reason });
  }
  return ledger;
}

/**
 * Rows with some value the normalizer accounted for in a table: its header
 * and band, its titles, its records and what it discarded with a reason. The
 * reader counts the same rows on its own; a difference is a lost row.
 */
export function rowsWithValueOf(
  table: Pick<
    NormalizedTable,
    'header_row_number' | 'header_band_row_number' | 'skipped'
  >,
  rows: Pick<ImportHandedRows, 'count'>,
): number {
  return (
    (table.header_row_number === null ? 0 : 1) +
    (table.header_band_row_number === null ? 0 : 1) +
    rows.count +
    table.skipped.filter((s) => s.reason !== 'blank').length
  );
}

/** Every row between the first and the last one is a record or has its reason. */
export function isWholeLedger(ledger: ImportRowLedger): boolean {
  const { first_row, last_row, received } = ledger;
  if (first_row === null || last_row === null) return received === 0;
  return last_row - first_row + 1 === received;
}
