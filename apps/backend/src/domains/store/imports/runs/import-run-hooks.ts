import type {
  ImportRunPosition,
  ImportRunStatus,
} from '../contracts/imports-contract';

/**
 * One move of a run that THIS actor won (compare-and-set, §13.2). Every
 * writer of `import_runs.status` that leaves `analyzing` or the load
 * (`queued`, `applying`, `needs_input(approval)`) or enters a terminal status
 * reports it here, AFTER its statement committed.
 */
export interface ImportRunMove {
  run_id: number;
  store_id: number;
  from: ImportRunPosition;
  to: ImportRunPosition;
  /** The move fixed `completed_at` / `undo_until` (first exit of the load). */
  sets_completion: boolean;
  /** Launch the mover owned: by now the run may belong to another one (u6-02). */
  job_id?: string | null;
}

/**
 * Post-transition seam (u2-07). The abstract class is the DI token and has
 * no dependencies, so the analysis workers (u2-03, `architecture.spec.ts`)
 * can hold it without reaching the bell (`NotificationDispatcher`) nor the
 * load (`apply/`): the implementation `ImportRunOutcomesService` is bound in
 * `ImportsModule`. Implementations never throw: a notice never breaks the
 * move that caused it.
 */
export abstract class ImportRunTransitionHooks {
  abstract afterMove(move: ImportRunMove): Promise<void>;

  /**
   * Second chance of `import.run.finished` for a run that already ended and
   * still holds its Vex reservation (the mover's hook never got there: a
   * failed read, a crash after the move). Emits only when THIS call takes
   * the reservation; `true` when it did. The reconciler calls it.
   */
  async reclaimFinished(_run: { id: number; store_id: number }): Promise<boolean> {
    return false;
  }
}

/**
 * `import.run.finished` leaves ONCE per run (u2-07, u5-12a): on the move
 * that fixes `completed_at` (first exit of the load to `completed`/`partial`)
 * or on the entry to `failed`, `cancelled` or `expired` (a run that never
 * wrote; those are terminal, so only one actor ever wins that move). A
 * continuation (`completed_at` already set) and an undo never emit again.
 */
export function importRunMoveFinishes(move: ImportRunMove): boolean {
  if (move.sets_completion) return true;
  return (
    move.to.status === 'failed' ||
    move.to.status === 'cancelled' ||
    move.to.status === 'expired'
  );
}

/** Statuses the load leaves to that end it (the `import_completed` bell). */
export const IMPORT_RUN_LOAD_END_STATUSES: readonly ImportRunStatus[] = [
  'completed',
  'partial',
  'failed',
  'cancelled',
];
