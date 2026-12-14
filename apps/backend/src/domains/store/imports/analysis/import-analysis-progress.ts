import type { StageProgress } from '../contracts/imports-contract';
import { initialImportStageProgress } from '../runs/import-run-state';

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
