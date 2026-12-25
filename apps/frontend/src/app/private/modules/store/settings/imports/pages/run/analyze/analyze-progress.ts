import type { ImportProgressEvent, ImportRunView } from '../../../../../../../../shared/constants/imports-contract';
import {
  IMPORT_ANALYZE_AI_STAGES,
  IMPORT_ANALYZE_STAGES,
  type ImportAnalyzeStage,
} from '../../../constants/copy/analyze';

const KEY_PREFIX = 'imports.progress.';
const SLOW_SUFFIX = '.slow';

/** Waiting for its turn to read with AI: the stage is «Leer con IA» only if this import has pages for it. */
const QUEUED = 'queued';

/** Stages on screen: «Leer con IA» only when some page needs it (§14.4). */
export const analyzeStages = (withAi: boolean): readonly ImportAnalyzeStage[] =>
  withAi ? IMPORT_ANALYZE_AI_STAGES : IMPORT_ANALYZE_STAGES;

/** Where the analysis is, from the `message_key` of the server (§13.1). */
export interface AnalyzePosition {
  /** Index in `analyzeStages`. */
  index: number;
  stage: ImportAnalyzeStage;
  /** The stage already lasts twice its estimate. */
  slow: boolean;
}

/** Another import of the store is being read with AI; this one waits for its turn. */
export const analyzeQueued = (messageKey: string): boolean => messageKey === KEY_PREFIX + QUEUED;

/** Any other key (just started) is the first stage. */
export function analyzePosition(messageKey: string, withAi = false): AnalyzePosition {
  const slow = messageKey.endsWith(SLOW_SUFFIX);
  const key = messageKey.startsWith(KEY_PREFIX)
    ? messageKey.slice(KEY_PREFIX.length, slow ? -SLOW_SUFFIX.length : undefined)
    : '';
  const wanted = key === QUEUED ? 'reading_ai' : key;
  const stages = analyzeStages(withAi);
  const index = Math.max(
    0,
    stages.findIndex((stage) => stage === wanted),
  );
  return { index, stage: stages[index], slow };
}

/** The import has pages read, being read or waiting to be read with AI. */
export function analyzeReadsWithAi(
  view: Pick<ImportRunView, 'needs_input_reason' | 'ai_consent' | 'message_key'>,
): boolean {
  if (view.needs_input_reason === 'ai_quota' || view.message_key.startsWith(`${KEY_PREFIX}reading_ai`)) return true;
  return !!view.ai_consent?.accepted_at && view.ai_consent.mode !== 'skip';
}

/** Progress inside one stage of one analysis (`revision` changes with each analysis). */
export interface AnalyzeStagePercent {
  public_id: string;
  revision: number;
  stage: string;
  percent: number;
}

/** The stream event as progress of this analysis; `null` when it says nothing of it. */
export function stagePercentOf(
  view: Pick<ImportRunView, 'public_id' | 'revision'>,
  event: ImportProgressEvent | null,
): AnalyzeStagePercent | null {
  if (!event || event.status !== 'analyzing' || event.public_id !== view.public_id) return null;
  // The AI lane reports the stage `reading`; its key tells it apart.
  const { stage } = analyzePosition(event.message_key, true);
  return {
    public_id: view.public_id,
    revision: view.revision,
    stage: stage === 'reading_ai' ? stage : event.stage,
    percent: event.percent,
  };
}

/**
 * The ONE bar: the server reports 0..100 per stage, so each stage is an equal
 * part of the whole and the bar never goes back to 0 between stages.
 */
export function analyzeOverallPercent(
  index: number,
  stagePercent: number,
  stages: number = IMPORT_ANALYZE_STAGES.length,
): number {
  return Math.floor((index * 100 + stagePercent) / stages);
}

const STORAGE_KEY = 'vendix.imports.analyze-progress';

/**
 * Last progress seen in this tab. The import read again after a reload brings
 * the stage but not its percentage, which only travels in the stream.
 */
export function rememberStagePercent(progress: AnalyzeStagePercent): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(progress));
  } catch {
    // Without storage the bar restarts at the beginning of its stage.
  }
}

export function recallStagePercent(view: Pick<ImportRunView, 'public_id' | 'revision'>): AnalyzeStagePercent | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null') as Partial<AnalyzeStagePercent> | null;
    if (saved?.public_id !== view.public_id || saved.revision !== view.revision) return null;
    const { stage, percent } = saved;
    if (typeof stage !== 'string' || typeof percent !== 'number' || !(percent >= 0 && percent <= 100)) return null;
    return { public_id: view.public_id, revision: view.revision, stage, percent };
  } catch {
    return null;
  }
}
