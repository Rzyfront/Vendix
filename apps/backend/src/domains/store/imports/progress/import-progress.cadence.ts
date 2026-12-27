import type { StageProgress } from '../contracts/imports-contract';
import { ImportProgressEtaTracker } from './import-eta-estimator';
import { IMPORT_PROGRESS_TUNING } from './import-progress.constants';

/** One report of an executor after the cadence: what to persist and send. */
export interface ImportProgressStep {
  /** The reported stages with `eta_seconds` / `slow` filled in. */
  progress: StageProgress[];
  /** Write `import_runs.stage_progress` now (§13.1: at most every 5 s). */
  persist: boolean;
  /**
   * Not written now, but check for a cancellation / newer revision (at most
   * every `cancelCheckMinIntervalMs`): the write used to be that check.
   */
  checkCancelled: boolean;
}

/** What makes a report «a new moment» that is written at once. */
function shapeOf(progress: readonly StageProgress[]): string {
  return progress
    .map((s) =>
      [s.phase, s.stage, s.status, s.target ?? '', s.source_id ?? '', s.slow === true].join(':'),
    )
    .join('|');
}

/**
 * Cadence of the progress of ONE job (analysis, AI lane, load or undo):
 * - estimates every running stage (`ImportProgressEtaTracker`, §13.1
 *   «Tiempo estimado»);
 * - decides when the executor persists `stage_progress`: the first report,
 *   any change of stage, status, table, source or «tardando más», and
 *   otherwise at most every `persistMinIntervalMs` (5 s); between writes it
 *   asks the executor to check for a cancellation at most every
 *   `cancelCheckMinIntervalMs` (1 s). Between writes the
 *   SSE keeps the author's screen live (throttled by the publisher), and the
 *   persisted row is what the backup polling and other tabs read.
 *
 * Create one per job execution; it keeps no tenant data beyond its run.
 */
export class ImportProgressCadence {
  private readonly eta: ImportProgressEtaTracker;
  private lastPersistAt: number | null = null;
  /** Last write or cancellation check (both see the run's status). */
  private lastCheckAt: number | null = null;
  private lastShape = '';
  /** Last report held back by the cadence (not written yet). */
  private unsaved: StageProgress[] | null = null;

  constructor(private readonly now: () => number = Date.now) {
    this.eta = new ImportProgressEtaTracker(now);
  }

  step(progress: readonly StageProgress[]): ImportProgressStep {
    const estimated = this.eta.apply(progress);
    const nowMs = this.now();
    const shape = shapeOf(estimated);
    const persist =
      this.lastPersistAt === null ||
      shape !== this.lastShape ||
      nowMs - this.lastPersistAt >= IMPORT_PROGRESS_TUNING.persistMinIntervalMs;
    if (persist) {
      this.lastPersistAt = nowMs;
      this.lastShape = shape;
    }
    const checkCancelled =
      !persist &&
      (this.lastCheckAt === null ||
        nowMs - this.lastCheckAt >= IMPORT_PROGRESS_TUNING.cancelCheckMinIntervalMs);
    if (persist || checkCancelled) this.lastCheckAt = nowMs;
    this.unsaved = persist ? null : estimated;
    return { progress: estimated, persist, checkCancelled };
  }

  /**
   * The last report held back since the last write, or `null`: the executor
   * writes it before its job leaves, so the backup polling does not stay up
   * to 5 s behind.
   */
  pending(): StageProgress[] | null {
    return this.unsaved;
  }

  /** The executor wrote `pending()` (or the run left its working status). */
  flushed(): void {
    this.unsaved = null;
  }

  /** Estimates without touching the persistence clock (final writes). */
  estimate(progress: readonly StageProgress[]): StageProgress[] {
    return this.eta.apply(progress);
  }
}
