import type {
  StageProgress,
  ImportStageUnit,
} from '../contracts/imports-contract';
import {
  IMPORT_PROGRESS_TUNING,
  type ImportEtaCostKind,
} from './import-progress.constants';

/**
 * Rounds an estimate to a readable range (§5 Tranquilidad: «unos 2 minutos»,
 * never a countdown to the second): up to a minute in steps of 10 s (up),
 * up to 10 minutes in steps of 30 s, then whole minutes.
 */
export function roundImportEtaSeconds(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  if (seconds < 60) return Math.max(10, Math.ceil(seconds / 10) * 10);
  if (seconds < 600) return Math.round(seconds / 30) * 30;
  return Math.round(seconds / 60) * 60;
}

/** Units of work of a stage, by kind of source (sheet, PDF page, image…). */
export type ImportEtaWorkload = Partial<{
  sheet_mb: number;
  pdf_pages: number;
  images: number;
  tables: number;
  rows: number;
}>;

const WORKLOAD_KIND: Record<
  keyof Required<ImportEtaWorkload>,
  ImportEtaCostKind
> = {
  sheet_mb: 'sheet_mb',
  pdf_pages: 'pdf_page',
  images: 'image',
  tables: 'table',
  rows: 'row',
};

/**
 * Base estimate of a stage before measuring (§5: «costo base por tipo»).
 * `null` when there is no work to estimate. The analysis pipeline may put the
 * result in the running stage's `eta_seconds` when it starts it.
 */
export function importBaseEstimateSeconds(
  workload: ImportEtaWorkload,
): number | null {
  let seconds = 0;
  for (const [key, kind] of Object.entries(WORKLOAD_KIND) as [
    keyof ImportEtaWorkload,
    ImportEtaCostKind,
  ][]) {
    const units = workload[key];
    if (typeof units === 'number' && Number.isFinite(units) && units > 0) {
      seconds += units * IMPORT_PROGRESS_TUNING.baseSecondsPerUnit[kind];
    }
  }
  return seconds > 0 ? seconds : null;
}

/** Default cost kind of each stage unit (analysis stages only). */
const UNIT_KIND: Record<ImportStageUnit, ImportEtaCostKind> = {
  bytes: 'sheet_mb',
  pages: 'pdf_page',
  tables: 'table',
  rows: 'row',
};

const BYTES_PER_MB = 1024 * 1024;

export interface ImportEtaEstimatorOptions {
  /** Units of the stage; `null` while unknown. */
  total: number | null;
  /** Base estimate of the whole stage in seconds; absent in the load. */
  baseEstimateSeconds?: number | null;
  /** When the stage started (ms since epoch). */
  startedAtMs: number;
}

export interface ImportEtaReading {
  /** Rounded seconds left; `null` until there is a base or a measurement. */
  eta_seconds: number | null;
  /** The stage already lasted `slowFactor` × its estimate (sticky). */
  slow: boolean;
}

/**
 * ETA of one stage (§5): starts from the base cost when there is one, and
 * every `recalibrateEveryMs` replaces it with `remaining / moving average of
 * units/s` over the last `rateWindowSamples` windows. Between recalibrations
 * the estimate stays put, so it never ticks down second by second.
 *
 * «Tardando más»: the reference is the stage's FIRST estimate of its whole
 * duration (the base cost or, without one, the first measured projection);
 * once the elapsed time exceeds `slowFactor` × that reference the flag stays
 * on until the stage ends. Recalibrated estimates do not move the reference,
 * otherwise a stage that keeps slowing down would never be flagged.
 */
export class ImportEtaEstimator {
  private total: number | null;
  private readonly startedAtMs: number;
  private lastSampleAtMs: number;
  private lastSampleDone = 0;
  private readonly rates: number[] = [];
  private eta: number | null = null;
  private referenceSeconds: number | null = null;
  private slow = false;

  constructor(options: ImportEtaEstimatorOptions) {
    this.total = validTotal(options.total);
    this.startedAtMs = options.startedAtMs;
    this.lastSampleAtMs = options.startedAtMs;
    const base = options.baseEstimateSeconds;
    if (typeof base === 'number' && Number.isFinite(base) && base > 0) {
      this.eta = roundImportEtaSeconds(base);
      this.referenceSeconds = base;
    }
  }

  update(done: number, nowMs: number, total?: number | null): ImportEtaReading {
    const safeDone = Number.isFinite(done) && done > 0 ? done : 0;
    let totalChanged = false;
    if (total !== undefined) {
      const next = validTotal(total);
      totalChanged = next !== this.total;
      this.total = next;
    }

    if (this.total !== null && safeDone >= this.total) {
      this.eta = 0;
    } else {
      const elapsedSinceSample = nowMs - this.lastSampleAtMs;
      if (elapsedSinceSample >= IMPORT_PROGRESS_TUNING.recalibrateEveryMs) {
        const delta = Math.max(0, safeDone - this.lastSampleDone);
        // Before the first unit there is nothing to measure: the idle wait is
        // folded into the first window with progress (e.g. the load's first
        // page), instead of averaging a 0 units/s sample in.
        if (delta === 0 && this.rates.length === 0) {
          return this.read(nowMs);
        }
        this.rates.push((delta * 1000) / elapsedSinceSample);
        if (this.rates.length > IMPORT_PROGRESS_TUNING.rateWindowSamples) {
          this.rates.shift();
        }
        this.lastSampleAtMs = nowMs;
        this.lastSampleDone = safeDone;
        this.recalibrate(safeDone, nowMs);
      } else if (totalChanged) {
        this.recalibrate(safeDone, nowMs);
      }
    }

    return this.read(nowMs);
  }

  private read(nowMs: number): ImportEtaReading {
    const elapsedSeconds = (nowMs - this.startedAtMs) / 1000;
    if (
      this.referenceSeconds !== null &&
      elapsedSeconds > IMPORT_PROGRESS_TUNING.slowFactor * this.referenceSeconds
    ) {
      this.slow = true;
    }
    return { eta_seconds: this.eta, slow: this.slow };
  }

  private recalibrate(done: number, nowMs: number): void {
    if (this.total === null || this.rates.length === 0) return;
    const rate = this.rates.reduce((sum, r) => sum + r, 0) / this.rates.length;
    if (rate <= 0) return;
    const remaining = (this.total - done) / rate;
    this.eta = roundImportEtaSeconds(remaining);
    if (this.referenceSeconds === null) {
      this.referenceSeconds = (nowMs - this.startedAtMs) / 1000 + remaining;
    }
  }
}

function validTotal(total: number | null | undefined): number | null {
  return typeof total === 'number' && Number.isFinite(total) && total >= 0
    ? total
    : null;
}

/**
 * Keeps one `ImportEtaEstimator` per running stage (and per module in the
 * load when it reports one entry per `target`) and fills `eta_seconds` / `slow` of the progress
 * the executors report. Used by the analysis worker and by the load job, so
 * both estimate the same way (§5).
 *
 * - Analysis/preload stages start from a base cost: the `eta_seconds` the
 *   pipeline put on the stage when it started it (computed per kind of source
 *   with `importBaseEstimateSeconds`) or, failing that, the default cost of
 *   the stage unit × its total.
 * - Apply/revert stages have no base: the estimate appears from the first
 *   measured page (§5 «se muestra a partir de la primera página»).
 */
export class ImportProgressEtaTracker {
  private readonly estimators = new Map<string, ImportEtaEstimator>();
  /**
   * `phase:stage` that ever reported more than one entry: they keep one
   * estimator per entry for the rest of the job, so the key never flips back
   * and forth (which would restart the measurement at every flip).
   */
  private readonly perEntry = new Set<string>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Returns a new array; the input is not mutated. */
  apply(progress: readonly StageProgress[]): StageProgress[] {
    const nowMs = this.now();
    // One bar per module when the executor reports one entry per table; a
    // single entry whose table or source changes (the load's global bar,
    // the AI lane over several files) keeps ONE estimator, so its measured
    // speed is not thrown away at every table or file.
    const entries = new Map<string, number>();
    for (const stage of progress) {
      const base = `${stage.phase}:${stage.stage}`;
      entries.set(base, (entries.get(base) ?? 0) + 1);
    }
    for (const [base, count] of entries) {
      if (count > 1) this.perEntry.add(base);
    }
    return progress.map((stage) => {
      const base = `${stage.phase}:${stage.stage}`;
      const key = this.perEntry.has(base)
        ? `${base}:${stage.target ?? ''}:${stage.source_id ?? ''}`
        : base;
      if (stage.status === 'done') {
        this.estimators.delete(key);
        return { ...stage, eta_seconds: 0, slow: false };
      }
      if (stage.status !== 'running') {
        this.estimators.delete(key);
        return stage;
      }
      let estimator = this.estimators.get(key);
      if (!estimator) {
        const startedAtMs = stage.started_at
          ? Date.parse(stage.started_at)
          : NaN;
        estimator = new ImportEtaEstimator({
          total: stage.total,
          baseEstimateSeconds: baseOf(stage),
          startedAtMs: Number.isFinite(startedAtMs)
            ? Math.min(startedAtMs, nowMs)
            : nowMs,
        });
        this.estimators.set(key, estimator);
      }
      const reading = estimator.update(stage.done, nowMs, stage.total);
      return { ...stage, eta_seconds: reading.eta_seconds, slow: reading.slow };
    });
  }
}

function baseOf(stage: StageProgress): number | null {
  if (stage.phase === 'apply' || stage.phase === 'revert') return null;
  if (typeof stage.eta_seconds === 'number' && stage.eta_seconds > 0) {
    return stage.eta_seconds;
  }
  if (stage.total === null || stage.total <= 0) return null;
  const units =
    stage.unit === 'bytes' ? stage.total / BYTES_PER_MB : stage.total;
  return (
    units * IMPORT_PROGRESS_TUNING.baseSecondsPerUnit[UNIT_KIND[stage.unit]]
  );
}
