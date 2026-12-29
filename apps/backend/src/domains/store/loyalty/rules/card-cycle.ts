import { localCivil, zonedWallClockToUtc } from '@common/utils/store-timezone.util';

export interface LoyaltyCardState {
  /** Suma del libro. */
  balance: number;
  stamps_required: number;
  /** El programa termina al completar y la tarjeta ya se completó. */
  card_full: boolean;
  /** Hay un premio de la tarjeta sin usar, apartar ni vencer. */
  has_unused_reward: boolean;
}

/**
 * Lo que sigue para que la tarjeta quede al día; se repite hasta `null`.
 *  - `void_reward`: faltan sellos y hay un premio sin usar. El premio se anula y
 *    vuelven los sellos que costó.
 *  - `complete`: alcanza para un premio. Lo que sobra queda para la siguiente.
 * Con el premio usado o apartado la tarjeta queda en negativo.
 */
export function nextCardStep(card: LoyaltyCardState): 'void_reward' | 'complete' | null {
  if (card.balance < 0) return card.has_unused_reward ? 'void_reward' : null;
  return card.balance >= card.stamps_required && !card.card_full ? 'complete' : null;
}

/** Último instante para reclamar: 11:59 p. m. de la sede donde se ganó. */
export function rewardExpiresAt(earned_at: Date, claim_days: number, timezone: string): Date {
  const { year, month, day } = localCivil(earned_at, timezone);
  return zonedWallClockToUtc(year, month, day + claim_days, 23, 59, 59, 999, timezone);
}

/** Cuándo vence una tarjeta por meses sin comprar. `null`: nunca. */
export function cardExpiresAt(last_purchase_at: Date, inactivity_months: number | null): Date | null {
  if (!inactivity_months) return null;
  const at = new Date(last_purchase_at);
  const day = at.getUTCDate();
  at.setUTCDate(1);
  at.setUTCMonth(at.getUTCMonth() + inactivity_months);
  const last_day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate();
  at.setUTCDate(Math.min(day, last_day));
  return at;
}

/**
 * Sellos de una compra que se fueron en un vencimiento. Un premio gasta primero los más
 * viejos, así que lo que había al vencer eran los últimos: `later` son los que llegaron
 * después de esta compra.
 */
export function expiredFromSale(
  sale_stamps: number,
  { expired, later }: { expired: number; later: number },
): number {
  return Math.min(Math.max(expired - Math.max(later, 0), 0), Math.max(sale_stamps, 0));
}

/**
 * Los sellos vencidos ya no estaban en la tarjeta: devolver una de esas compras no
 * deja debiendo. Devuelve el ajuste del vencimiento que acompaña al movimiento.
 *  - `expired`: sellos de esa compra que siguen vencidos.
 *  - `restored`: los que ya se devolvieron así, y vuelven a vencer si la compra vuelve.
 */
export function expiredCorrection(
  difference: number,
  { expired, restored }: { expired: number; restored: number },
): number {
  return difference < 0 ? Math.min(-difference, expired) : -Math.min(difference, restored);
}
