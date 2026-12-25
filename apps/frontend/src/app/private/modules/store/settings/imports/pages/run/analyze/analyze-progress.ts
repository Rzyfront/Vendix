import type { ImportProgressEvent, ImportRunView } from '../../../../../../../../shared/constants/imports-contract';
import { IMPORT_ANALYZE_STAGES, type ImportAnalyzeStage } from '../../../constants/copy/analyze';

const KEY_PREFIX = 'imports.progress.';
const SLOW_SUFFIX = '.slow';

/** Where the analysis is, from the `message_key` of the server (§13.1). */
export interface AnalyzePosition {
  /** Index in `IMPORT_ANALYZE_STAGES`. */
  index: number;
  stage: ImportAnalyzeStage;
  /** The stage already lasts twice its estimate. */
  slow: boolean;
}

/** Any other key (just started, waiting for its turn) is the first stage. */
export function analyzePosition(messageKey: string): AnalyzePosition {
  const slow = messageKey.endsWith(SLOW_SUFFIX);
  const key = messageKey.startsWith(KEY_PREFIX)
    ? messageKey.slice(KEY_PREFIX.length, slow ? -SLOW_SUFFIX.length : undefined)
    : '';
  const index = Math.max(
    0,
    IMPORT_ANALYZE_STAGES.findIndex((stage) => stage === key),
  );
  return { index, stage: IMPORT_ANALYZE_STAGES[index], slow };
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
  return { public_id: view.public_id, revision: view.revision, stage: event.stage, percent: event.percent };
}

/**
 * The ONE bar: the server reports 0..100 per stage, so each stage is an equal
 * part of the whole and the bar never goes back to 0 between stages.
 */
export function analyzeOverallPercent(index: number, stagePercent: number): number {
  return Math.floor((index * 100 + stagePercent) / IMPORT_ANALYZE_STAGES.length);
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
