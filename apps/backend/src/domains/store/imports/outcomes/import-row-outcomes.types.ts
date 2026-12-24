import type { ImportRowOutcome, ImportTableTally } from '../contracts/imports-contract';

/**
 * What happened to each row of the file (odd/tasks/importador-universal.md
 * §18.1, D21/R6; u6-21).
 *
 * Como dueño de una tienda, quiero ver cuántas filas trajo mi archivo y qué
 * pasó con cada una, también un mes después, para saber que no se perdió nada.
 */

/** Codes of `import_row_outcomes.failure_code` this unit writes itself. */
export const IMPORT_OUTCOME_CODES = {
  /** Left out by «Quedarme con la última» (same code as its notice in the staging). */
  duplicateInFile: 'duplicate_in_file',
  /** Row of a stock sheet whose product was already loaded (until O2). */
  stockOfExisting: 'stock_of_existing',
  /** The person chose not to import the sheet. */
  tableSkipped: 'table_skipped',
  /** The module gave no answer for the row: it was not written. */
  notWritten: 'not_written',
} as const;

/** Result of a row the writer answered, by staging row id. */
export interface ImportLoadedRow {
  row_id: number;
  outcome: Extract<ImportRowOutcome, 'created' | 'updated' | 'unchanged' | 'existing' | 'excluded' | 'error'>;
  failure_code?: string | null;
  entity?: string | null;
  entity_id?: number | null;
}

export type ImportOutcomeCounts = Record<ImportRowOutcome, number>;

/** One table of `import_runs.tally`: ids and figures only. */
export interface ImportStoredTableTally extends Omit<ImportTableTally, 'received' | 'outcomes'> {
  source_id: number;
  /** `null`: analysed before its rows were counted; it has to be analysed again. */
  received: number | null;
  outcomes: ImportOutcomeCounts | null;
  /** Of `created_without_stock`, how many by reason (`variants_without_quantity`…). */
  stock_reasons: Record<string, number>;
  /** Only the rows a retry took from its parent. */
  retry?: true;
}

export interface ImportRunTally {
  tables: ImportStoredTableTally[];
  /** Sum of the tables that were counted. */
  total: { received: number; outcomes: ImportOutcomeCounts; created_without_stock: number };
  /** Tables that say nothing until they are analysed again. */
  uncounted_tables: number;
}
