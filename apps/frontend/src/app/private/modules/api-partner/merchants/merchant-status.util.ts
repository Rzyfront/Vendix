import { formatStoreDateTime } from '../../../../shared/utils/date.util';
import type { BadgeVariant } from '../../../../shared/components/badge/badge.component';

/** Comercios are Colombian (DIAN): the cut-off is shown in Colombia time. */
export const MERCHANT_TIMEZONE = 'America/Bogota';

/** K6 / P31 = A: the panel warns from 7 days before the cut-off. */
export const EXPIRY_WARNING_DAYS = 7;

/** K9: shown while the comercio is not paid. */
export const PAY_TO_EMIT_NOTICE = 'Paga este comercio para empezar a emitir.';

/** States where the comercio had a paid period but no longer emits (S16, K5). */
export const LAPSED_STATES = ['grace_soft', 'grace_hard', 'expired', 'suspended', 'blocked'];

export type MerchantStatusTone = 'active' | 'pending' | 'warning' | 'error' | 'inactive';

/** One label per tone, so cards can map the badge value back to its text. */
export const MERCHANT_STATUS_LABEL: Record<MerchantStatusTone, string> = {
  active: 'Pagado',
  pending: 'Sin pagar',
  warning: 'Pago pendiente',
  error: 'Vencido',
  inactive: 'Dado de baja',
};

export interface MerchantStatus {
  label: string;
  /** Key understood by the table status badge (`status-*` classes). */
  tone: MerchantStatusTone;
  variant: BadgeVariant;
}

/**
 * Status of a comercio from its subscription state (or the «sin plan» label
 * of the list endpoint). Only `active` with a future cut-off emits (S16, K5):
 * any grace state already reads as «Vencido».
 */
export function merchantStatus(
  state: string | null | undefined,
  periodEnd?: string | null,
  now: Date = new Date(),
): MerchantStatus {
  const s = (state ?? '').toLowerCase();
  if (!s || s === 'sin plan' || s === 'no_plan' || s === 'draft') {
    return { label: 'Sin pagar', tone: 'pending', variant: 'warning' };
  }
  if (s === 'active') {
    if (periodEnd && new Date(periodEnd).getTime() <= now.getTime()) {
      return { label: 'Vencido', tone: 'error', variant: 'error' };
    }
    return { label: 'Pagado', tone: 'active', variant: 'success' };
  }
  if (s === 'pending_payment') {
    return { label: 'Pago pendiente', tone: 'warning', variant: 'warning' };
  }
  if (s === 'cancelled') {
    return { label: 'Dado de baja', tone: 'inactive', variant: 'neutral' };
  }
  if (LAPSED_STATES.includes(s)) {
    return { label: 'Vencido', tone: 'error', variant: 'error' };
  }
  return { label: 'Sin pagar', tone: 'pending', variant: 'warning' };
}

/** Whole days left until the cut-off (ceil); null without a date. */
export function daysUntilCutoff(
  periodEnd: string | null | undefined,
  now: Date = new Date(),
): number | null {
  if (!periodEnd) return null;
  const end = new Date(periodEnd).getTime();
  if (Number.isNaN(end)) return null;
  return Math.ceil((end - now.getTime()) / 86_400_000);
}

/** Cut-off date and time («dd/mm/aaaa hh:mm», Colombia). */
export function formatCutoff(periodEnd: string | null | undefined): string {
  return periodEnd ? formatStoreDateTime(periodEnd, MERCHANT_TIMEZONE) : '—';
}

/**
 * K6 and S16: notice of the ficha when the cut-off is 7 days away or less, or
 * when the subscription already lapsed (grace, `expired`, `suspended`…): there
 * is no grace for API comercios (K5), so any of those states does not emit.
 * Null when there is nothing to warn (no paid period, or more than 7 days left).
 */
export function expiryNotice(
  state: string | null | undefined,
  periodEnd: string | null | undefined,
  now: Date = new Date(),
): string | null {
  const s = (state ?? '').toLowerCase();
  if (LAPSED_STATES.includes(s)) {
    return periodEnd
      ? `La suscripción venció el ${formatCutoff(periodEnd)}. Este comercio no emite documentos: renuévala para volver a emitir.`
      : 'La suscripción está vencida. Este comercio no emite documentos: renuévala para volver a emitir.';
  }
  if (s !== 'active') return null;
  const days = daysUntilCutoff(periodEnd, now);
  if (days === null || days > EXPIRY_WARNING_DAYS) return null;
  const when = formatCutoff(periodEnd);
  if (days <= 0) {
    return `La suscripción venció el ${when}. Este comercio ya no emite: renuévala para seguir emitiendo.`;
  }
  const plural = days === 1 ? 'día' : 'días';
  return `La suscripción vence en ${days} ${plural}, el ${when}. Ese mismo día deja de emitir si no la renuevas.`;
}
