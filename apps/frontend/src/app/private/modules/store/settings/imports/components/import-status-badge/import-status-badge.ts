import type { BadgeVariant } from '../../../../../../../shared/components/badge/badge.component';
import type {
  ImportRunCloseReason,
  ImportRunStatus,
  NeedsInputReason,
} from '../../../../../../../shared/constants/imports-contract';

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
  decisions: badge('Requiere tu decisión', 'warning', 'help-circle'),
  ai_consent: badge('Esperando tu permiso para usar IA', 'warning', 'sparkles'),
  ai_quota: badge('IA en pausa', 'warning', 'pause'),
  ai_unavailable: badge('Sin saldo de IA', 'neutral', 'sparkles'),
  subscription_state: badge('Suscripción inactiva', 'error', 'lock'),
  approval: badge('Esperando aprobación', 'warning', 'shield-alert'),
};

const STATUS_BADGES: Readonly<Record<Exclude<ImportRunStatus, 'needs_input'>, ImportStatusBadge>> = {
  uploaded: badge('Borrador', 'neutral', 'upload-cloud'),
  analyzing: badge('Analizando', 'info', 'loader-2'),
  ready: badge('Lista para cargar', 'success', 'check'),
  queued: badge('Esperando turno', 'info', 'hourglass'),
  applying: badge('Cargando', 'info', 'loader-2'),
  completed: badge('Completada', 'success', 'check-circle'),
  partial: badge('Cargada en parte', 'warning', 'alert-triangle'),
  reverting: badge('Deshaciendo', 'info', 'loader-2'),
  partially_reverted: badge('Deshecha en parte', 'warning', 'rotate-ccw'),
  reverted: badge('Deshecha', 'neutral', 'rotate-ccw'),
  failed: badge('Falló', 'error', 'x-circle'),
  cancelled: badge('Descartada', 'neutral', 'ban'),
  expired: badge('Vencida', 'neutral', 'clock'),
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
