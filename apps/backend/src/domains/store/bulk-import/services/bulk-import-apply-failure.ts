import type {
  BulkImportApplyRowResult,
  BulkPreparedRow,
} from '../bulk-import.types';

/**
 * Rows of a batch (or page) whose write threw before any per-row result came
 * back. They are reported as `failed` and never marked as applied, so a retry
 * processes them again while rows already confirmed stay skipped.
 */
export function failedApplyResults(
  rows: BulkPreparedRow[],
  err: unknown,
  code: 'APPLY_BATCH_FAILED' | 'APPLY_PAGE_FAILED',
): BulkImportApplyRowResult[] {
  const reason = err instanceof Error ? err.message : String(err);
  return rows.map((row) => ({
    row: row.row_number,
    status: 'failed',
    code,
    message: `No se confirmó esta fila porque el lote falló (${reason}). No quedó marcada como aplicada; puedes reintentar.`,
  }));
}
