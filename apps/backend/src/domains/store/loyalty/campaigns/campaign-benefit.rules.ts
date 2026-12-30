import type { LoyaltyBenefitInput } from '../../../../messaging/queue/loyalty-card-channel.registry';

/** QUI-1492 §11.4 — el beneficio que entrega una campaña por la tarjeta. Sin base de datos. */

const DAY = 86_400_000;
export const DOUBLE_STAMP_MAX_DAYS = 7;
/** El doble sello suma dos, no más. */
export const DOUBLE_STAMP_MULTIPLIER = 2;

/** Lo que está mal en las fechas del doble sello; `null` si sirven. */
export function windowProblem({ kind, starts_at, ends_at }: LoyaltyBenefitInput, now: Date): string | null {
  if (kind !== 'double_stamp') return null;
  if (!ends_at) return 'Escoge hasta cuándo dura el doble sello.';
  if (ends_at <= starts_at) return 'El doble sello debe terminar después de empezar.';
  if (ends_at.getTime() - starts_at.getTime() > DOUBLE_STAMP_MAX_DAYS * DAY) {
    return `El doble sello puede durar hasta ${DOUBLE_STAMP_MAX_DAYS} días.`;
  }
  if (ends_at <= now) return 'El doble sello ya terminó. Escoge otra fecha.';
  return null;
}

/**
 * Una campaña guardada se vuelve a enviar otro día: el doble sello corre los días que
 * hagan falta, a las mismas horas, para no salir ya terminado.
 */
export function movedTo(benefit: LoyaltyBenefitInput, at: Date): LoyaltyBenefitInput {
  const { kind, starts_at, ends_at } = benefit;
  if (kind !== 'double_stamp') return { ...benefit, starts_at: at };
  if (!ends_at || ends_at > at) return benefit;
  const days = Math.floor((at.getTime() - ends_at.getTime()) / DAY) + 1;
  const move = (date: Date) => new Date(date.getTime() + days * DAY);
  return { ...benefit, starts_at: move(starts_at), ends_at: move(ends_at) };
}

/**
 * Cuánto pueden costar los premios. El doble sello acerca el premio un sello por persona;
 * el adelantado y el cupón, si todas lo usan.
 */
export function prizeTotal(
  kind: LoyaltyBenefitInput['kind'],
  each: number | null,
  recipients: number,
  stamps_required: number,
): number | null {
  if (each == null) return null;
  return Math.round(kind === 'double_stamp' ? (each * recipients) / stamps_required : each * recipients);
}
