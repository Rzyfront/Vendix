import type { BadgeVariant } from '../../../../../../../shared/components/badge/badge.component';
import type {
  ImportRunCloseReason,
  ImportRunStatus,
  NeedsInputReason,
} from '../../../../../../../shared/constants/imports-contract';
import { IMPORT_STATUS_BADGE_LABELS } from '../../constants/copy/common';

/** What the badge needs from `ImportRunView` (also the history rows and Vex block). */
export interface ImportStatusBadgeInput {
  status: ImportRunStatus;
  needs_input_reason: NeedsInputReason | null;
  close_reason?: ImportRunCloseReason | null;
}

export interface ImportStatusBadge {
  label: string;
  variant: BadgeVariant;
  icon: string;
}

const badge = (label: string, variant: BadgeVariant, icon: string): ImportStatusBadge => ({
  label,
  variant,
  icon,
});

const NEEDS_INPUT_BADGES: Readonly<Record<NeedsInputReason, ImportStatusBadge>> = {
  decisions: badge(IMPORT_STATUS_BADGE_LABELS.needs_input.decisions, 'warning', 'help-circle'),
  ai_consent: badge(IMPORT_STATUS_BADGE_LABELS.needs_input.ai_consent, 'warning', 'sparkles'),
  ai_quota: badge(IMPORT_STATUS_BADGE_LABELS.needs_input.ai_quota, 'warning', 'pause'),
  ai_unavailable: badge(IMPORT_STATUS_BADGE_LABELS.needs_input.ai_unavailable, 'neutral', 'sparkles'),
  subscription_state: badge(IMPORT_STATUS_BADGE_LABELS.needs_input.subscription_state, 'error', 'lock'),
  approval: badge(IMPORT_STATUS_BADGE_LABELS.needs_input.approval, 'warning', 'shield-alert'),
};

const STATUS_BADGES: Readonly<Record<Exclude<ImportRunStatus, 'needs_input'>, ImportStatusBadge>> = {
  uploaded: badge(IMPORT_STATUS_BADGE_LABELS.status.uploaded, 'neutral', 'upload-cloud'),
  analyzing: badge(IMPORT_STATUS_BADGE_LABELS.status.analyzing, 'info', 'loader-2'),
  ready: badge(IMPORT_STATUS_BADGE_LABELS.status.ready, 'success', 'check'),
  queued: badge(IMPORT_STATUS_BADGE_LABELS.status.queued, 'info', 'hourglass'),
  applying: badge(IMPORT_STATUS_BADGE_LABELS.status.applying, 'info', 'loader-2'),
  completed: badge(IMPORT_STATUS_BADGE_LABELS.status.completed, 'success', 'check-circle'),
  partial: badge(IMPORT_STATUS_BADGE_LABELS.status.partial, 'warning', 'alert-triangle'),
  reverting: badge(IMPORT_STATUS_BADGE_LABELS.status.reverting, 'info', 'loader-2'),
  partially_reverted: badge(IMPORT_STATUS_BADGE_LABELS.status.partially_reverted, 'warning', 'rotate-ccw'),
  reverted: badge(IMPORT_STATUS_BADGE_LABELS.status.reverted, 'neutral', 'rotate-ccw'),
  failed: badge(IMPORT_STATUS_BADGE_LABELS.status.failed, 'error', 'x-circle'),
  cancelled: badge(IMPORT_STATUS_BADGE_LABELS.status.cancelled, 'neutral', 'ban'),
  expired: badge(IMPORT_STATUS_BADGE_LABELS.status.expired, 'neutral', 'clock'),
};

/** Fallback for a `needs_input` without a known reason (never blank). */
const NEEDS_INPUT_FALLBACK = NEEDS_INPUT_BADGES.decisions;

/**
 * The ONE map status → text, variant and icon (ODD §14.3). Icon + text +
 * color, never color alone; no progress status uses `primary`.
 */
export function importStatusBadge(input: ImportStatusBadgeInput): ImportStatusBadge {
  if (input.status === 'needs_input') {
    return (input.needs_input_reason && NEEDS_INPUT_BADGES[input.needs_input_reason]) || NEEDS_INPUT_FALLBACK;
  }
  if (input.status === 'completed' && input.close_reason === 'auto_closed') {
    return STATUS_BADGES.partial;
  }
  return STATUS_BADGES[input.status];
}
