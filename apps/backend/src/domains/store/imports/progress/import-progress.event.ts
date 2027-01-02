import {
  IMPORT_PROGRESS_EVENT,
  IMPORT_RUN_STATUSES,
  IMPORT_STAGE_KEYS,
  isImportTargetKey,
  isNeedsInputReason,
  type ImportLoadModule,
  type ImportProgressEvent,
  type ImportRunCounters,
  type ImportRunStatus,
  type ImportStageKey,
  type NeedsInputReason,
  type StageProgress,
} from '../contracts/imports-contract';
import { roundImportEtaSeconds } from './import-eta-estimator';

/**
 * What the `import.progress` event is built from (§13.1): the run's status,
 * its `needs_input_reason`, its `counters` (`import_runs.counters`, raw JSON)
 * and its `stage_progress` (raw JSON or the executor's in-memory copy).
 * Everything is validated field by field: nothing else travels.
 */
export interface ImportProgressState {
  public_id: string;
  status: ImportRunStatus;
  needs_input_reason?: unknown;
  counters?: unknown;
  /** `import_runs.ai_usage` (raw JSON): source of `counters.ai_tokens`. */
  ai_usage?: unknown;
  stage_progress: unknown;
}

/** Statuses in which a worker is moving the run: the stage drives the text. */
export const IMPORT_PROGRESS_WORKING_STATUSES: ReadonlySet<ImportRunStatus> =
  new Set(['analyzing', 'queued', 'applying', 'reverting']);

/** Statuses that end a phase successfully: the last stage reads 100 %. */
const SUCCESS_STATUSES: ReadonlySet<ImportRunStatus> = new Set([
  'needs_input',
  'ready',
  'completed',
  'reverted',
]);

const COUNTER_KEYS: readonly (keyof ImportRunCounters)[] = [
  'created',
  'updated',
  'skipped',
  'errors',
  'reverted',
  'blocked',
  'ai_tokens',
];

const STAGE_KEYS: ReadonlySet<string> = new Set(IMPORT_STAGE_KEYS);
const RUN_STATUSES: ReadonlySet<string> = new Set(IMPORT_RUN_STATUSES);

export const isImportRunStatusValue = (value: unknown): value is ImportRunStatus =>
  typeof value === 'string' && RUN_STATUSES.has(value);

const isId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0;

const nonNegative = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;

/** Only well-formed stages (a stage key and a known status) are considered. */
export function importStagesOf(value: unknown): StageProgress[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (stage): stage is StageProgress =>
      !!stage &&
      typeof stage === 'object' &&
      STAGE_KEYS.has((stage as StageProgress).stage) &&
      typeof (stage as StageProgress).status === 'string',
  );
}

/**
 * The stage the event talks about: the one running (or failed); otherwise
 * the last one finished; otherwise the first one.
 */
export function currentImportStage(
  progress: readonly StageProgress[],
): StageProgress | null {
  if (progress.length === 0) return null;
  const active = progress.find(
    (stage) => stage.status === 'running' || stage.status === 'failed',
  );
  if (active) return active;
  for (let i = progress.length - 1; i >= 0; i -= 1) {
    if (progress[i].status === 'done') return progress[i];
  }
  return progress[0];
}

/** Stage named by a run that has not reported any yet (e.g. just queued). */
function fallbackStage(status: ImportRunStatus): ImportStageKey {
  if (status === 'queued' || status === 'applying') return 'apply';
  if (status === 'reverting' || status === 'reverted') return 'revert';
  return 'reading';
}

function percentOf(stage: StageProgress | null, status: ImportRunStatus): number {
  if (SUCCESS_STATUSES.has(status)) return 100;
  if (!stage || status === 'queued') return 0;
  const total = stage.total;
  if (typeof total !== 'number' || !Number.isFinite(total) || total <= 0) {
    return stage.status === 'done' ? 100 : 0;
  }
  const ratio = nonNegative(stage.done) / total;
  return Math.max(0, Math.min(100, Math.floor(ratio * 100)));
}

const recordOf = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

/**
 * AI tokens the run has used so far («IA usada», §13.1). The AI lanes
 * account every attempt with a response in `import_runs.ai_usage` (`total`,
 * `llm_tokens`; §8.2, §13.4) as it happens, so that is the live source; a
 * `counters.ai_tokens` written by an executor wins only when it is higher.
 * Derived on read: no second counter to keep in sync.
 */
export function importRunAiTokens(counters: unknown, aiUsage: unknown): number {
  const usage = recordOf(aiUsage);
  return Math.max(
    nonNegative(recordOf(counters).ai_tokens),
    nonNegative(usage.total),
    nonNegative(usage.llm_tokens),
  );
}

/**
 * `import_runs.counters` with every key of the contract, as integers ≥ 0;
 * `ai_tokens` from `importRunAiTokens` (with the run's `ai_usage`).
 */
export function importRunCountersOf(
  value: unknown,
  aiUsage?: unknown,
): ImportRunCounters {
  const source = recordOf(value);
  const counters = {} as ImportRunCounters;
  for (const key of COUNTER_KEYS) counters[key] = nonNegative(source[key]);
  counters.ai_tokens = importRunAiTokens(value, aiUsage);
  return counters;
}

const etaStep = (seconds: number): number =>
  seconds < 60 ? 10 : seconds < 600 ? 30 : 60;

/**
 * The ONE time estimate of the run (§13.1): a rounded range around the
 * stage's estimate («Faltan 1–2 min»), never a countdown to the second.
 * `null` without an estimate (the UI says «Calculando el tiempo…»).
 */
export function importEtaRange(
  seconds: number | null | undefined,
): [number, number] | null {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return null;
  }
  const low = roundImportEtaSeconds(seconds * 0.8);
  let high = roundImportEtaSeconds(seconds * 1.25);
  if (high <= low) high = low + etaStep(low);
  return [low, high];
}

/**
 * Text key of the moment (§13.1 «Etapas visibles»; the catalogue lives in the
 * frontend):
 * - while a worker moves the run: `imports.progress.<stage>`, with
 *   `reading_ai` for the AI lane (it reads page by page: «Leyendo la página
 *   4 de 12»), `queued` while waiting for its locks, and the suffix `.slow`
 *   once the stage lasts twice its estimate («Está tardando más de lo
 *   normal»);
 * - otherwise the same key as `ImportRunView.message_key`:
 *   `imports.status.<status>` or `imports.status.needs_input.<reason>`.
 */
export function importProgressMessageKey(
  status: ImportRunStatus,
  reason: NeedsInputReason | null,
  stage: StageProgress | null,
): string {
  if (!IMPORT_PROGRESS_WORKING_STATUSES.has(status)) {
    return `imports.status.${status === 'needs_input' && reason ? `needs_input.${reason}` : status}`;
  }
  if (status === 'queued') return 'imports.progress.queued';
  const key = stage
    ? stage.stage === 'reading' && stage.unit === 'pages'
      ? 'reading_ai'
      : stage.stage
    : fallbackStage(status);
  const slow = stage?.status === 'running' && stage.slow === true;
  return `imports.progress.${key}${slow ? '.slow' : ''}`;
}

/**
 * u4-05 (§8.4): an AI reading waiting for its turn — the store's two AI
 * readers are busy — leaves its `reading` stage (unit `pages`) `pending`
 * with nothing running: «En cola», like a load waiting for its locks.
 */
function waitingAiReader(status: ImportRunStatus, stages: readonly StageProgress[]): boolean {
  return (
    status === 'analyzing' &&
    !stages.some((s) => s.status === 'running' || s.status === 'failed') &&
    stages.some((s) => s.stage === 'reading' && s.unit === 'pages' && s.status === 'pending')
  );
}

/** Modules of the load, field by field; an entry that is not one does not travel. */
function loadModulesOf(value: unknown): ImportLoadModule[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry): ImportLoadModule[] => {
    const { target, state, written, errors } = recordOf(entry);
    if (!isImportTargetKey(target) || (state !== 'waiting' && state !== 'loading' && state !== 'done')) return [];
    const counted = typeof written === 'number' && typeof errors === 'number';
    return [{ target, state, ...(counted ? { written: nonNegative(written), errors: nonNegative(errors) } : {}) }];
  });
}

/**
 * Builds the `import.progress` payload (§13.1): `public_id`, status, reason,
 * stage, integer percentage, the run counters (`ai_tokens` feeds «IA
 * usada»), the ETA range, the text key, the source/table in progress and,
 * in the AI lane, that source's pages read / to read («página N de M»).
 * Built field by field on purpose — the stage `message` (it may name a file),
 * timestamps, row values and any extra key never travel.
 */
export function buildImportProgressEvent(
  state: ImportProgressState,
): ImportProgressEvent {
  const stages = importStagesOf(state.stage_progress);
  // While queued, the analysis stages are history: the run waits for its
  // load (`apply`), whatever stage finished last.
  const current = currentImportStage(stages);
  const stage =
    state.status === 'queued' && current?.stage !== 'apply' ? null : current;
  const reason =
    state.status === 'needs_input' && isNeedsInputReason(state.needs_input_reason)
      ? state.needs_input_reason
      : null;
  const working = IMPORT_PROGRESS_WORKING_STATUSES.has(state.status);
  const event: ImportProgressEvent = {
    type: IMPORT_PROGRESS_EVENT,
    public_id: state.public_id,
    status: state.status,
    needs_input_reason: reason,
    stage: stage?.stage ?? fallbackStage(state.status),
    percent: percentOf(stage, state.status),
    counters: importRunCountersOf(state.counters, state.ai_usage),
    eta_range:
      working && stage?.status === 'running'
        ? importEtaRange(stage.eta_seconds)
        : null,
    message_key: waitingAiReader(state.status, stages)
      ? 'imports.progress.queued'
      : importProgressMessageKey(state.status, reason, stage),
  };
  if (stage && isId(stage.source_id)) event.source_id = stage.source_id;
  if (stage && isImportTargetKey(stage.target)) event.target = stage.target;
  if (state.status === 'applying' && stage?.stage === 'apply') {
    const modules = loadModulesOf(stage.modules);
    if (modules.length > 0) event.load_modules = modules;
  }
  // AI lane: «Leyendo la página N de M» of the source in progress, live.
  if (
    stage &&
    event.source_id !== undefined &&
    stage.stage === 'reading' &&
    stage.unit === 'pages' &&
    isId(stage.pages_total) &&
    typeof stage.pages_done === 'number' &&
    Number.isInteger(stage.pages_done) &&
    stage.pages_done >= 0 &&
    stage.pages_done <= stage.pages_total
  ) {
    event.pages_done = stage.pages_done;
    event.pages_total = stage.pages_total;
  }
  return event;
}

/**
 * `eta_range` and `message_key` of `GET store/imports/:public_id` from the
 * persisted `stage_progress` (written at most every 5 s), so the backup
 * polling and another tab show the same thing as the stream.
 */
export function importProgressSummary(
  state: ImportProgressState,
): Pick<ImportProgressEvent, 'eta_range' | 'message_key'> {
  const event = buildImportProgressEvent(state);
  return { eta_range: event.eta_range, message_key: event.message_key };
}
