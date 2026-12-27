import {
  type ImportProgressEvent,
  type ImportRunView,
  type ImportTargetKey,
  isImportTargetKey,
} from '../../../../../../../../shared/constants/imports-contract';

const SLOW_SUFFIX = '.slow';
const STORAGE_KEY = 'vendix.imports.apply-progress';

/** Rows written and rejected so far. */
export interface ApplyFigures {
  written: number;
  errors: number;
}

/** How far one load is. Only the stream brings it, so this tab remembers the last one for a reload. */
export interface ApplyProgress {
  percent: number;
  /** Module being written now. */
  current: ImportTargetKey | null;
  /** Modules this tab already saw finish. */
  done: readonly ImportTargetKey[];
  /** What this tab saw each module write; one that was already going when the tab opened has none. */
  figures: Readonly<Partial<Record<ImportTargetKey, ApplyFigures>>>;
  /** Figures of the whole load in the last event. */
  seen: ApplyFigures | null;
}

/** An undo keeps the revision of its load: its `status` tells them apart. */
type LoadId = Pick<ImportRunView, 'public_id' | 'revision'> & Partial<Pick<ImportRunView, 'status' | 'counters' | 'completed_at'>>;

const stageOf = (view: LoadId): 'applying' | 'reverting' => (view.status === 'reverting' ? 'reverting' : 'applying');

const NOTHING: ApplyProgress = { percent: 0, current: null, done: [], figures: {}, seen: null };
const ZERO: ApplyFigures = { written: 0, errors: 0 };

const figuresOf = (counters: ImportRunView['counters']): ApplyFigures => ({
  written: counters.created + counters.updated,
  errors: counters.errors,
});

/**
 * The load had written nothing when this tab read it: the first event is all of
 * its module. Asked before the first event, because the store puts its figures in the view.
 */
const fromTheStart = (view: LoadId): boolean => {
  if (view.completed_at || !view.counters) return false;
  const { written, errors } = figuresOf(view.counters);
  return written + errors === 0;
};

const startOf = (view: LoadId): ApplyProgress => (fromTheStart(view) ? { ...NOTHING, seen: ZERO } : NOTHING);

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
  // The stream counts the whole load: what grew since the last event is of the module being written.
  const now = figuresOf(event.counters);
  const seen = before.seen;
  const starts = !!current && current !== before.current && !before.done.includes(current);
  const base = current ? (before.figures[current] ?? (seen && starts ? ZERO : null)) : null;
  const figures = { ...before.figures };
  if (current && seen && base) {
    figures[current] = {
      written: base.written + Math.max(0, now.written - seen.written),
      errors: base.errors + Math.max(0, now.errors - seen.errors),
    };
  }
  return { percent: event.percent, current, done: [...done], figures, seen: now };
}

const isFigures = (value: unknown): value is ApplyFigures => {
  const { written, errors } = (value ?? {}) as Partial<Record<keyof ApplyFigures, unknown>>;
  return typeof written === 'number' && typeof errors === 'number';
};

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
    if (saved?.['public_id'] !== view.public_id || saved['revision'] !== view.revision) return startOf(view);
    if (saved['stage'] !== stageOf(view)) return startOf(view);
    const { percent, current, done } = saved;
    if (typeof percent !== 'number' || !(percent >= 0 && percent <= 100) || !Array.isArray(done)) return startOf(view);
    return {
      percent,
      current: isImportTargetKey(current) ? current : null,
      done: done.filter(isImportTargetKey),
      figures: Object.fromEntries(
        Object.entries(saved['figures'] ?? {}).filter(([key, value]) => isImportTargetKey(key) && isFigures(value)),
      ),
      seen: isFigures(saved['seen']) ? saved['seen'] : null,
    };
  } catch {
    return startOf(view);
  }
}
