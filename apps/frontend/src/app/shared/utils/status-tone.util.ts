import type { BadgeVariant } from '../components/badge/badge.component';

/**
 * QUI-1014 — one fixed color per business state, the same in the order
 * detail, the scheduled-orders agenda, Production and KDS.
 *
 * Every pill renders through the shared `app-badge`, whose variants read the
 * theme tokens (gray→neutral, amber→warning, green→success, blue→info,
 * red→error): they flip in dark mode, keep AA contrast in both themes and do
 * not depend on the store brand color.
 *
 * | Tone          | Variant  | States                                            |
 * | ------------- | -------- | ------------------------------------------------- |
 * | `pending`     | neutral  | Pendiente, En espera, Programado, Creada          |
 * | `in_progress` | warning  | En preparación, En producción, Procesando, Enviada |
 * | `ready`       | success  | Listo, Finalizada                                 |
 * | `delivered`   | info     | Entregado / Entregada                             |
 * | `cancelled`   | error    | Cancelado / Cancelada                             |
 * | `expired`     | neutral  | Vencido (closed without delivery, QUI-761)        |
 */
export type StatusTone =
  | 'pending'
  | 'in_progress'
  | 'ready'
  | 'delivered'
  | 'cancelled'
  | 'expired';

export const STATUS_TONE_VARIANT: Record<StatusTone, BadgeVariant> = {
  pending: 'neutral',
  in_progress: 'warning',
  ready: 'success',
  delivered: 'info',
  cancelled: 'error',
  expired: 'neutral',
};

const KITCHEN_TONES: Record<string, StatusTone> = {
  pending: 'pending',
  in_preparation: 'in_progress',
  ready: 'ready',
  delivered: 'delivered',
  cancelled: 'cancelled',
  expired: 'expired',
};

const PRODUCTION_TONES: Record<string, StatusTone> = {
  draft: 'pending',
  released: 'pending',
  in_progress: 'in_progress',
  partially_completed: 'in_progress',
  completed: 'ready',
  cancelled: 'cancelled',
};

const SCHEDULED_TONES: Record<string, StatusTone> = {
  scheduled: 'pending',
  in_production: 'in_progress',
  ready: 'ready',
  delivered: 'delivered',
  expired: 'expired',
  cancelled: 'cancelled',
};

/**
 * Order lifecycle on the same scale. `pending_payment` and `refunded` are not
 * one of the five shared states; they keep the amber they already had (an
 * open matter that needs follow-up).
 */
const ORDER_STATE_VARIANTS: Record<string, BadgeVariant> = {
  draft: STATUS_TONE_VARIANT.pending,
  created: STATUS_TONE_VARIANT.pending,
  pending_payment: 'warning',
  processing: STATUS_TONE_VARIANT.in_progress,
  shipped: STATUS_TONE_VARIANT.in_progress,
  delivered: STATUS_TONE_VARIANT.delivered,
  finished: STATUS_TONE_VARIANT.ready,
  cancelled: STATUS_TONE_VARIANT.cancelled,
  refunded: 'warning',
  // Orders list only (`list_state`): a refund that did not cover the whole order.
  partially_refunded: 'warning',
};

function variantOf(
  tones: Record<string, StatusTone>,
  status: string | null | undefined,
): BadgeVariant {
  const tone = status ? tones[status] : undefined;
  return tone ? STATUS_TONE_VARIANT[tone] : 'neutral';
}

/** KDS ticket / dish state (`kitchen_tickets.status`). */
export function kitchenStatusVariant(status: string | null | undefined): BadgeVariant {
  return variantOf(KITCHEN_TONES, status);
}

/** Production order state (`production_orders.status`). */
export function productionStatusVariant(status: string | null | undefined): BadgeVariant {
  return variantOf(PRODUCTION_TONES, status);
}

/**
 * Order-level production summary (`orders.production_status`):
 * pending / in_progress / completed.
 */
export function orderProductionStatusVariant(
  status: string | null | undefined,
): BadgeVariant {
  return variantOf(PRODUCTION_TONES, status === 'pending' ? 'draft' : status);
}

/** Scheduled order display state of the agenda. */
export function scheduledStatusVariant(status: string | null | undefined): BadgeVariant {
  return variantOf(SCHEDULED_TONES, status);
}

/** Order lifecycle state (`orders.state`). */
export function orderStateVariant(state: string | null | undefined): BadgeVariant {
  return (state && ORDER_STATE_VARIANTS[state]) || 'neutral';
}

/**
 * Solid accent of each variant, for dots, side borders and soft tints behind
 * `--color-text-primary` text. Never use it as text color: a raw accent on its
 * own tint does not reach AA.
 */
export const BADGE_VARIANT_ACCENT: Record<BadgeVariant, string> = {
  neutral: 'var(--color-text-muted, #94a3b8)',
  warning: 'var(--color-warning, #f59e0b)',
  success: 'var(--color-success, #16a34a)',
  info: 'var(--color-info, #3b82f6)',
  primary: 'var(--color-info, #3b82f6)',
  error: 'var(--color-error, #dc2626)',
  service: '#8b5cf6',
};

/** Accent of a scheduled order state (agenda cards and legend). */
export function scheduledStatusAccent(status: string | null | undefined): string {
  return BADGE_VARIANT_ACCENT[scheduledStatusVariant(status)];
}

/**
 * Text color of each variant for the custom badges of the shared table and
 * item list (`badgeConfig.colorFn`), which paint the color as text over its
 * own soft tint. The 700 shade of each theme scale flips to a light tone in
 * dark mode, so the text stays readable on the tint in both themes and never
 * depends on the store brand color.
 */
export const BADGE_VARIANT_TEXT_COLOR: Record<BadgeVariant, string> = {
  neutral: 'var(--color-neutral-600, #475569)',
  warning: 'var(--color-warning-700, #b45309)',
  success: 'var(--color-success-700, #15803d)',
  info: 'var(--color-info-700, #1d4ed8)',
  primary: 'var(--color-info-700, #1d4ed8)',
  error: 'var(--color-error-700, #b91c1c)',
  service: '#7c3aed',
};

/** Badge color of an order state in the orders list: the same hue as the order detail. */
export function orderStateColor(state: string | null | undefined): string {
  return BADGE_VARIANT_TEXT_COLOR[orderStateVariant(state)];
}
