import type { ImportRowOutcome, ImportRunTallyView, ImportTableTally } from '../contracts/imports-contract';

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
  /** The person left the page of the document out. */
  pageExcluded: 'page_excluded',
  /** A received XML already in Documentos recibidos: «Cargar» does not write it. */
  registered: 'received_document_registered',
  /** Row of a stock sheet whose product comes with batches: those are its stock (u6-08). */
  stockInBatches: 'stock_in_batches',
  /** Batch of a product whose stock the person chose to load without batches (u6-08). */
  batchNotChosen: 'batch_not_chosen',
  /** Batch without units: there is nothing to load (u6-08). */
  batchEmpty: 'batch_empty',
  /** The module gave no answer for the row: it was not written. */
  notWritten: 'not_written',
} as const;

/**
 * Why the module left a row out of a table that loads whole (D21: nothing is
 * lost without its reason). The row is `skip` in the staging and `excluded` in
 * its outcome, and goes in the errors file.
 */
export const IMPORT_EXCLUSION_CODES = [
  'unbalanced',
  'too_many_lines',
  'empty_entry',
  'amount_too_big',
  'invalid_amount',
  'invalid_date',
  'account_missing',
  'account_not_postable',
  'third_party_too_long',
  'issued_after_cutoff',
  'period_closed',
  'period_missing',
  'declaration_presented',
  'opening_overlap',
  'auto_entries_overlap',
  'excluded_by_decision',
  'total_row',
  'zero_balance',
] as const;
export type ImportExclusionCode = (typeof IMPORT_EXCLUSION_CODES)[number];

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
export interface ImportStoredTableTally extends ImportTableTally {
  /** Of `created_without_stock`, how many by reason (`variants_without_quantity`…). */
  stock_reasons: Record<string, number>;
  /** The same of `updated_without_stock`; missing = none. Apart, so nobody adds them to the created ones. */
  updated_stock_reasons?: Record<string, number>;
  /** The same of `unchanged_without_stock`; missing = none. */
  unchanged_stock_reasons?: Record<string, number>;
}

export interface ImportRunTally extends Omit<ImportRunTallyView, 'tables'> {
  tables: ImportStoredTableTally[];
}

/** What to do with a stock the answer about the balance left out: the same words in the load and in its result. */
export const STOCK_BY_HAND =
  'Carga su cantidad en Inventario → Ajustes → Carga con plantilla. Esa carga crea su asiento: si tu balance ya trae este inventario, quedaría dos veces en tu contabilidad y tendrías que ajustarlo con un asiento';
