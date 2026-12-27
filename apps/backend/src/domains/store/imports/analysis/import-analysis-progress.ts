import type { StageProgress } from '../contracts/imports-contract';
import { initialImportStageProgress } from '../runs/import-run-state';

export const IMPORT_AI_READING_FAILED_MESSAGE =
  'No pudimos terminar la lectura con IA por un problema técnico. Intenta de nuevo.';
export const IMPORT_ANALYSIS_FAILED_MESSAGE =
  'No pudimos terminar el análisis por un problema técnico. Intenta de nuevo.';

/** The running stages back to `pending`, with their counters: the run waits for the person. */
export function markRunningWaiting(progress: StageProgress[]): StageProgress[] {
  return progress.map((stage) => {
    if (stage.status !== 'running') return stage;
    const { message: _said, ...rest } = stage;
    return { ...rest, status: 'pending' as const, eta_seconds: null, slow: false };
  });
}

/** The running (or first pending) stage marked failed with its message. */
export function markRunningFailed(
  progress: StageProgress[],
  message: string,
): StageProgress[] {
  const base = progress.length > 0 ? progress : initialImportStageProgress();
  const running = base.findIndex((stage) => stage.status === 'running');
  const index =
    running >= 0 ? running : base.findIndex((stage) => stage.status === 'pending');
  const finishedAt = new Date().toISOString();
  return base.map((stage, i) =>
    i === index
      ? { ...stage, status: 'failed' as const, message, finished_at: finishedAt }
      : stage,
  );
}
