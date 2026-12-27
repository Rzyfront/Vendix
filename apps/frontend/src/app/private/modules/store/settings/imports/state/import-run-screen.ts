import type {
  ImportRunStatus,
  ImportRunView,
  ImportTargetKey,
  NeedsInputReason,
} from '../../../../../../shared/constants/imports-contract';
import { IMPORT_ACTION_LABELS, IMPORT_SCREEN_PRIMARY } from '../constants/copy/common';

/** Screen the run shell paints for a state (no route per step, §14.3). */
export type ImportScreen = 'upload' | 'analyze' | 'review' | 'apply' | 'closure';

export interface ImportScreenInfo {
  screen: ImportScreen;
  /** 0-based index in «Subir · Revisar · Cargar · Listo»; `null` = no steps line. */
  step: 0 | 1 | 2 | 3 | null;
  /** The current step waits for the person (`pending` of `app-steps-line`). */
  pending: boolean;
  /** «Primaria» of §14.3 (`{n}` filled by the screen); `null` = none or from `available_actions`. */
  primary: string | null;
}

type Position = Pick<ImportRunView, 'status' | 'needs_input_reason'>;

const info = (
  screen: ImportScreen,
  step: ImportScreenInfo['step'],
  pending: boolean,
  primary: string | null,
): ImportScreenInfo => ({ screen, step, pending, primary });

const NEEDS_INPUT_SCREENS: Readonly<Record<NeedsInputReason, ImportScreenInfo>> = {
  ai_consent: info('analyze', 1, true, IMPORT_ACTION_LABELS.read_all),
  // «La de 14.9»: Analizando picks it from `available_actions`.
  ai_quota: info('analyze', 1, true, null),
  decisions: info('review', 1, false, IMPORT_SCREEN_PRIMARY.review),
  ai_unavailable: info('review', 1, true, IMPORT_SCREEN_PRIMARY.review),
  subscription_state: info('review', 1, true, IMPORT_SCREEN_PRIMARY.review),
  approval: info('apply', 2, true, IMPORT_SCREEN_PRIMARY.approval),
};

const STATUS_SCREENS: Readonly<Record<Exclude<ImportRunStatus, 'needs_input'>, ImportScreenInfo>> = {
  uploaded: info('upload', 0, false, IMPORT_SCREEN_PRIMARY.upload),
  analyzing: info('analyze', 1, false, null),
  ready: info('review', 1, false, IMPORT_SCREEN_PRIMARY.review),
  queued: info('apply', 2, false, null),
  applying: info('apply', 2, false, null),
  completed: info('apply', 3, false, IMPORT_SCREEN_PRIMARY.done),
  partial: info('apply', 3, true, IMPORT_SCREEN_PRIMARY.partial),
  reverting: info('apply', 3, false, null),
  partially_reverted: info('apply', 3, false, IMPORT_SCREEN_PRIMARY.done),
  reverted: info('apply', 3, false, IMPORT_SCREEN_PRIMARY.done),
  failed: info('closure', null, false, IMPORT_SCREEN_PRIMARY.closure),
  cancelled: info('closure', null, false, IMPORT_SCREEN_PRIMARY.closure),
  expired: info('closure', null, false, IMPORT_SCREEN_PRIMARY.closure),
};

/** Map state → screen of §14.3 (`@switch` of the run shell). */
export function importScreenFor(position: Position): ImportScreenInfo {
  if (position.status === 'needs_input') {
    return (
      (position.needs_input_reason && NEEDS_INPUT_SCREENS[position.needs_input_reason]) ||
      NEEDS_INPUT_SCREENS.decisions
    );
  }
  return STATUS_SCREENS[position.status];
}

/** Closing statuses: the header marks «Historial» (§14.2). */
export const IMPORT_CLOSING_STATUSES: readonly ImportRunStatus[] = [
  'completed',
  'partial',
  'reverted',
  'partially_reverted',
  'failed',
  'cancelled',
  'expired',
];

/** The person looking at the import is not its author (§11.1). */
export const isForeignImport = (view: Pick<ImportRunView, 'actor'>): boolean => view.actor?.is_me === false;

const DISCARDABLE_REASONS: readonly NeedsInputReason[] = [
  'decisions',
  'ai_consent',
  'ai_quota',
  'ai_unavailable',
  'subscription_state',
];

/** `items` in the order their modules load (`load_modules`); without it, as they come. */
export function importInLoadOrder<T>(
  view: Pick<ImportRunView, 'load_modules'>,
  items: readonly T[],
  targetOf: (item: T) => ImportTargetKey,
): T[] {
  const order = new Map((view.load_modules ?? []).map(({ target }, index) => [target, index]));
  const rank = (item: T): number => order.get(targetOf(item)) ?? order.size;
  return [...items].sort((a, b) => rank(a) - rank(b));
}

type LoadPosition = Pick<ImportRunView, 'completed_at'> & Partial<Pick<ImportRunView, 'counters' | 'approval'>>;

/**
 * Some page of the load was already applied: from then on it is stopped, never
 * discarded. The server says it (`approval.applied`): a page of rows with
 * errors, or that only made categories, moves no counter.
 */
export const importLoadWrote = (view: LoadPosition): boolean =>
  view.completed_at !== null || !!view.approval?.applied || (view.counters?.created ?? 0) + (view.counters?.updated ?? 0) > 0;

/**
 * «Descartar importación» (§14.3): only the author, in every state before the
 * load. A continuation (it already has `completed_at`) is never discarded, and
 * the approval card only offers it while no page was applied.
 */
export function canDiscardImport(
  view: Pick<ImportRunView, 'status' | 'needs_input_reason' | 'actor'> & LoadPosition,
): boolean {
  if (isForeignImport(view)) return false;
  switch (view.status) {
    case 'uploaded':
    case 'analyzing':
    case 'ready':
      return true;
    case 'queued':
      return view.completed_at === null;
    case 'needs_input':
      if (view.needs_input_reason === 'approval') return !importLoadWrote(view);
      return view.needs_input_reason !== null && DISCARDABLE_REASONS.includes(view.needs_input_reason);
    default:
      return false;
  }
}

/** Statuses where the server keeps working and the screen follows progress. */
export const IMPORT_IN_FLIGHT_STATUSES: readonly ImportRunStatus[] = [
  'analyzing',
  'queued',
  'applying',
  'reverting',
];
