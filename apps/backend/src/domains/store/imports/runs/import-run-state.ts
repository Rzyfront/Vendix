import {
  IMPORT_RUN_TRANSITIONS,
  canTransitionImportRunStatus,
  type ImportRunStatus,
  type StageProgress,
} from '../contracts/imports-contract';

/**
 * State machine of `import_runs.status`. The ONE adjacency table lives in the
 * shared contract (§13.2, `IMPORT_RUN_NODE_TRANSITIONS`, with its
 * reason-level guard `checkImportRunTransition`); this module only re-exports
 * its status-level projection. Every writer of the status goes through
 * `ImportRunsService.transition`, which applies it as a compare-and-set
 * (`updateMany where status in <allowed sources>`), so two actors racing
 * never both win.
 */
export { IMPORT_RUN_TRANSITIONS };

export const canTransitionImportRun = canTransitionImportRunStatus;

/** Statuses from which `to` is reachable. */
export const importRunSourcesOf = (to: ImportRunStatus): ImportRunStatus[] =>
  (Object.keys(IMPORT_RUN_TRANSITIONS) as ImportRunStatus[]).filter((from) =>
    canTransitionImportRun(from, to),
  );

/**
 * §5 Cancelación: in analysis or preview the cancellation is immediate and
 * without effects (it deletes the staging). Cancelling a load (`queued`,
 * `applying`, `needs_input(approval)`) belongs to `ImportRunControlService`
 * (u2-07): `applying` stops at the end of the current page.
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
