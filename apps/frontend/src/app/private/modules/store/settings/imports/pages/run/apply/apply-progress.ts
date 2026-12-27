import {
  type ImportProgressEvent,
  type ImportRunView,
  type ImportTargetKey,
  isImportTargetKey,
} from '../../../../../../../../shared/constants/imports-contract';

const SLOW_SUFFIX = '.slow';
const STORAGE_KEY = 'vendix.imports.apply-progress';

/** How far one load is. Only the stream brings it, so this tab remembers the last one for a reload. */
export interface ApplyProgress {
  percent: number;
  /** Module being written now. */
  current: ImportTargetKey | null;
  /** Modules this tab already saw finish. */
  done: readonly ImportTargetKey[];
}

/** An undo keeps the revision of its load: its `status` tells them apart. */
type LoadId = Pick<ImportRunView, 'public_id' | 'revision'> & Partial<Pick<ImportRunView, 'status'>>;

const stageOf = (view: LoadId): 'applying' | 'reverting' => (view.status === 'reverting' ? 'reverting' : 'applying');

const NOTHING: ApplyProgress = { percent: 0, current: null, done: [] };

/** The load already lasts twice its estimate (§13.1). */
export const importApplySlow = (messageKey: string): boolean => messageKey.endsWith(SLOW_SUFFIX);

/** The next progress after one event; an event of another import, or of another stage, changes nothing. */
export function nextApplyProgress(
  before: ApplyProgress,
  view: LoadId,
  event: ImportProgressEvent | null,
): ApplyProgress {
  if (!event || event.status !== stageOf(view) || event.public_id !== view.public_id) return before;
  const current = event.target ?? before.current;
  const done = new Set(before.done);
  if (before.current && before.current !== current) done.add(before.current);
  // A module may come back (its second page after another one).
  if (current) done.delete(current);
  return { percent: event.percent, current, done: [...done] };
}

export function rememberApplyProgress(view: LoadId, progress: ApplyProgress): void {
  try {
    sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ public_id: view.public_id, revision: view.revision, stage: stageOf(view), ...progress }),
    );
  } catch {
    // Without storage the bar waits for the next event.
  }
}

/** A new undo starts from zero, also after another one of the same import. */
export function forgetApplyProgress(): void {
  try {
    sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Nothing was remembered.
  }
}

export function recallApplyProgress(view: LoadId): ApplyProgress {
  try {
    const saved = JSON.parse(sessionStorage.getItem(STORAGE_KEY) ?? 'null') as Record<string, unknown> | null;
    if (saved?.['public_id'] !== view.public_id || saved['revision'] !== view.revision) return NOTHING;
    if (saved['stage'] !== stageOf(view)) return NOTHING;
    const { percent, current, done } = saved;
    if (typeof percent !== 'number' || !(percent >= 0 && percent <= 100) || !Array.isArray(done)) return NOTHING;
    return {
      percent,
      current: isImportTargetKey(current) ? current : null,
      done: done.filter(isImportTargetKey),
    };
  } catch {
    return NOTHING;
  }
}
