const PURPOSE_PREFIX = 'service_rental';

/**
 * `payment_requests` has no metadata column, so the booking id travels in the
 * purpose tag (`service_rental:<booking id>`, 15 + digits <= VarChar(30)).
 */
export function rentalPrepayPurpose(bookingId: number): string {
  return `${PURPOSE_PREFIX}:${bookingId}`;
}

/** Booking id of a rental prepay purpose, or null for any other purpose. */
export function bookingIdFromRentalPurpose(purpose: string | null | undefined): number | null {
  const match = /^service_rental:(\d+)$/.exec(purpose ?? '');
  return match ? Number(match[1]) : null;
}
