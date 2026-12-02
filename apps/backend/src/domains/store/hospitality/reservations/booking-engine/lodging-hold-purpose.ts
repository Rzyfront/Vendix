const PURPOSE_PREFIX = 'lodging_hold';

/**
 * QUI-1063 — `payment_requests` has no metadata column, so the web hold's
 * reservation id travels in the purpose tag (`lodging_hold:<reservation id>`,
 * 13 + digits <= VarChar(30)), like `service_rental:<booking id>`.
 */
export function lodgingHoldPurpose(reservationId: number): string {
  return `${PURPOSE_PREFIX}:${reservationId}`;
}

/** Reservation id of a web hold payment purpose, or null for any other purpose. */
export function reservationIdFromLodgingPurpose(purpose: string | null | undefined): number | null {
  const match = /^lodging_hold:(\d+)$/.exec(purpose ?? '');
  return match ? Number(match[1]) : null;
}

/** Prefix shared by every web hold purpose (to list them with `startsWith`). */
export const LODGING_HOLD_PURPOSE_PREFIX = `${PURPOSE_PREFIX}:`;
