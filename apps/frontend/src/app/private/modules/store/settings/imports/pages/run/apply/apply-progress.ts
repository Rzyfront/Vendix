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
  /**
   * Records already written when `current` started, to say how many it has.
   * `null`: this tab opened with the load under way, or the module came back.
   */
  base: number | null;
}

/** Records the load wrote so far. */
export const importWritten = ({ counters }: Pick<ImportRunView, 'counters'>): number =>
  counters.created + counters.updated;

/** An undo keeps the revision of its load: its `status` tells them apart. */
type LoadId = Pick<ImportRunView, 'public_id' | 'revision'> & Partial<Pick<ImportRunView, 'status'>>;

const stageOf = (view: LoadId): 'applying' | 'reverting' => (view.status === 'reverting' ? 'reverting' : 'applying');

const NOTHING: ApplyProgress = { percent: 0, current: null, done: [], base: null };

/** The load already lasts twice its estimate (§13.1). */
export const importApplySlow = (messageKey: string): boolean => messageKey.endsWith(SLOW_SUFFIX);

/**
 * The next progress after one event; an event of another import, or of another
 * stage, changes nothing. `planned` is what each module brings: the events are
 * spaced out, so one may come with the end of a module and the start of the next.
 */
export function nextApplyProgress(
  before: ApplyProgress,
  view: LoadId,
  event: ImportProgressEvent | null,
  planned: (target: ImportTargetKey) => number = () => 0,
): ApplyProgress {
  if (!event || event.status !== stageOf(view) || event.public_id !== view.public_id) return before;
  const current = event.target ?? before.current;
  const done = new Set(before.done);
  if (before.current && before.current !== current) done.add(before.current);
  const returned = !!current && current !== before.current && before.done.includes(current);
  let base = before.base;
  if (returned) base = null;
  else if (base !== null && before.current && before.current !== current) {
    base = Math.min(importWritten(event), base + planned(before.current));
  }
  // A module may come back (its second page after another one).
  if (current) done.delete(current);
  return { percent: event.percent, current, done: [...done], base };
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
    const { percent, current, done, base } = saved;
    if (typeof percent !== 'number' || !(percent >= 0 && percent <= 100) || !Array.isArray(done)) return NOTHING;
    return {
      percent,
      current: isImportTargetKey(current) ? current : null,
      done: done.filter(isImportTargetKey),
      base: typeof base === 'number' && base >= 0 ? base : null,
    };
  } catch {
    return NOTHING;
  }
}
