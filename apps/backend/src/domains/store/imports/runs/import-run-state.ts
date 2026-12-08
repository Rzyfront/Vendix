import type {
  ImportRunStatus,
  StageProgress,
} from '../contracts/imports-contract';

/**
 * State machine of `import_runs.status` (odd/tasks/importador-universal.md
 * §2.2, §5 Cancelación, §9). The ONE table of allowed moves: every writer of
 * the status goes through `ImportRunsService.transition`, which applies it as
 * a compare-and-set (`updateMany where status in <allowed sources>`), so two
 * actors racing (the analysis worker and a user cancelling) never both win.
 *
 * - `uploaded`     → the run exists, analysis is queued.
 * - `analyzing`    → stages 1–6 running (also a re-analysis from the preview).
 * - `needs_input`  → the preview waits for decision cards (§3.3, §4.3).
 * - `ready`        → the preview can be confirmed.
 * - `applying`     → the load job runs (f0-13); `partial` can resume it.
 * - `reverting`    → undo running (f1-19).
 * - `failed`, `cancelled`, `reverted`, `expired` are final.
 */
export const IMPORT_RUN_TRANSITIONS: Readonly<
  Record<ImportRunStatus, readonly ImportRunStatus[]>
> = {
  uploaded: ['analyzing', 'cancelled', 'failed', 'expired'],
  analyzing: ['needs_input', 'ready', 'failed', 'cancelled'],
  needs_input: ['analyzing', 'ready', 'cancelled', 'expired'],
  ready: ['analyzing', 'needs_input', 'applying', 'cancelled', 'expired'],
  applying: ['completed', 'partial', 'failed'],
  completed: ['reverting'],
  partial: ['applying', 'reverting'],
  reverting: ['reverted', 'partial', 'failed'],
  failed: [],
  cancelled: [],
  reverted: [],
  expired: [],
};

export const canTransitionImportRun = (
  from: ImportRunStatus,
  to: ImportRunStatus,
): boolean => IMPORT_RUN_TRANSITIONS[from]?.includes(to) ?? false;

/** Statuses from which `to` is reachable. */
export const importRunSourcesOf = (to: ImportRunStatus): ImportRunStatus[] =>
  (Object.keys(IMPORT_RUN_TRANSITIONS) as ImportRunStatus[]).filter((from) =>
    canTransitionImportRun(from, to),
  );

/**
 * §5 Cancelación: in analysis or preview the cancellation is immediate and
 * without effects (it deletes the staging). Cancelling a load (`applying`)
 * stops at the end of the current page and leaves the run `partial`; that
 * belongs to the load job (f0-13), not to this endpoint.
 */
export const IMPORT_RUN_IMMEDIATE_CANCEL_STATUSES: readonly ImportRunStatus[] =
  ['uploaded', 'analyzing', 'needs_input', 'ready'];

/** Spanish text of each analysis stage while it runs (§5 Tranquilidad). */
const ANALYSIS_STAGE_MESSAGES = {
  reading: 'Leyendo archivos',
  detecting: 'Detectando estructura',
  classifying: 'Clasificando',
  relating: 'Relacionando',
  validating: 'Validando',
} as const;

export type ImportAnalysisStageKey = keyof typeof ANALYSIS_STAGE_MESSAGES;

/** Visible order of the analysis stages (§5, «Análisis»). */
export const IMPORT_ANALYSIS_STAGES: readonly ImportAnalysisStageKey[] = [
  'reading',
  'detecting',
  'classifying',
  'relating',
  'validating',
];

const ANALYSIS_STAGE_UNITS: Record<
  ImportAnalysisStageKey,
  StageProgress['unit']
> = {
  reading: 'bytes',
  detecting: 'tables',
  classifying: 'tables',
  relating: 'tables',
  validating: 'rows',
};

export const importAnalysisStageMessage = (
  stage: ImportAnalysisStageKey,
): string => ANALYSIS_STAGE_MESSAGES[stage];

/** Initial `stage_progress` of a new run: every analysis stage pending. */
export const initialImportStageProgress = (): StageProgress[] =>
  IMPORT_ANALYSIS_STAGES.map((stage) => ({
    stage,
    phase: 'analysis',
    status: 'pending',
    unit: ANALYSIS_STAGE_UNITS[stage],
    done: 0,
    total: null,
    eta_seconds: null,
    message: ANALYSIS_STAGE_MESSAGES[stage],
    started_at: null,
    finished_at: null,
  }));
