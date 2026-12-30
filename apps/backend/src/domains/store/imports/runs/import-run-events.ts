import type { ImportRunStatus } from '../contracts/imports-contract';

/** Event of the end of a run (u2-07 emits it, u5-12a listens). */
export const IMPORT_RUN_FINISHED_EVENT = 'import.run.finished';

/** A part of a file shared out by periods moved (u6-12): the next one may go on. */
export const IMPORT_PERIOD_MOVED_EVENT = 'import.period.moved';

export interface ImportPeriodMovedEvent {
  store_id: number;
  split_group_id: string;
}

/** `import_runs.vex_row_reservation` (§10.3): the rows Vex reserved at confirm. */
export interface ImportVexRowReservation {
  key: string;
  reserved: number;
  /** End (epoch ms) of the 24 h window it was taken from: another window never pays for it. */
  until?: number;
}

/**
 * Payload of `import.run.finished`, emitted ONCE per run
 * (`importRunMoveFinishes`). `vex_row_reservation` is the reservation the
 * run held, taken and cleared (`SET vex_row_reservation = NULL … RETURNING`)
 * in the same operation that emits, so the listener of u5-12a adjusts the
 * counter (`INCRBY applied_rows − reserved`) or releases it (`DECRBY
 * reserved`) at most once; `null` = no reservation.
 *
 * Delivery contract (what a listener may rely on):
 * - A run WITH a reservation always gets the event, exactly once with the
 *   reservation: if the mover's hook is lost (failed read, crash after the
 *   move) the reconciler emits it later (`reclaimFinished`, ≥ 2 min after
 *   the end). The retention sweep (u2-11) never expires such a run.
 * - A run WITHOUT a reservation gets it at most once: a draft the hourly
 *   retention sweep expires (rare: the reconciler, every minute, usually
 *   gets there first) or whose mover's hook failed emits nothing. A
 *   listener that needs every end must not rely on this event for runs
 *   without a reservation.
 * - In the race between a late mover and the reconciler, the one without the
 *   reservation may still emit a second event with `vex_row_reservation:
 *   null`: listeners adjust only on a non-null reservation.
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
  const { key, reserved, until } = value as Record<string, unknown>;
  if (typeof key !== 'string' || key.length === 0) return null;
  const n = Number(reserved);
  if (!Number.isSafeInteger(n) || n < 0) return null;
  return { key, reserved: n, ...(Number.isSafeInteger(until) ? { until: until as number } : {}) };
}
