import type { ImportRunStatus } from '../contracts/imports-contract';

/** Event of the end of a run (u2-07 emits it, u5-12a listens). */
export const IMPORT_RUN_FINISHED_EVENT = 'import.run.finished';

/** `import_runs.vex_row_reservation` (§10.3): the rows Vex reserved at confirm. */
export interface ImportVexRowReservation {
  key: string;
  reserved: number;
}

/**
 * Payload of `import.run.finished`, emitted ONCE per run
 * (`importRunMoveFinishes`). `vex_row_reservation` is the reservation the
 * run held, taken and cleared (`SET vex_row_reservation = NULL … RETURNING`)
 * in the same operation that emits, so the listener of u5-12a adjusts the
 * counter (`INCRBY applied_rows − reserved`) or releases it (`DECRBY
 * reserved`) at most once; `null` = no reservation.
 */
export interface ImportRunFinishedEvent {
  run_id: number;
  store_id: number;
  status: ImportRunStatus;
  /** Rows written by the load (`counters.created + counters.updated`). */
  applied_rows: number;
  vex_row_reservation: ImportVexRowReservation | null;
}

export function parseImportVexRowReservation(
  value: unknown,
): ImportVexRowReservation | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { key, reserved } = value as Record<string, unknown>;
  if (typeof key !== 'string' || key.length === 0) return null;
  const n = Number(reserved);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return { key, reserved: n };
}
