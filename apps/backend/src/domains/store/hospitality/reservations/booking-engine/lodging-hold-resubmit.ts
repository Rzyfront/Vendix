import { Prisma } from '@prisma/client';
import { holdExpiry, paymentResubmitMinutes } from './booking-engine-text';
import { reservationIdFromLodgingPurpose } from './lodging-hold-purpose';

type Tx = Prisma.TransactionClient;

/**
 * QUI-1063c (decision 7, option B) — a hotel rejecting a web hold's transfer
 * receipt after (or right before) its deadline gives the guest a short window
 * to send another one: the store setting `hospitality.payment_resubmit_minutes`
 * (default 120, 15-1440), independent of `booking_hold_minutes`. Returns the
 * new deadline, or null when the request is not a web hold or still has at
 * least that window left. Read-only: `extendLodgingHoldInTx` applies it.
 */
export async function lodgingResubmitDeadlineInTx(
  tx: Tx,
  request: { store_id: number; purpose: string; expires_at: Date | null },
  now: Date,
): Promise<Date | null> {
  if (reservationIdFromLodgingPurpose(request.purpose) == null) return null;
  const row = await tx.store_settings.findFirst({
    where: { store_id: request.store_id },
    select: { settings: true },
  });
  const hospitality = ((row?.settings as Record<string, unknown> | null)?.hospitality ?? {}) as {
    payment_resubmit_minutes?: unknown;
  };
  const deadline = holdExpiry(now, paymentResubmitMinutes(hospitality.payment_resubmit_minutes));
  if (request.expires_at && request.expires_at >= deadline) return null;
  return deadline;
}

/**
 * Moves the web hold's deadline to `deadline`, so the expiry job does not
 * release the room before the guest's new receipt arrives. Only a hold still
 * `tentative` is touched.
 */
export async function extendLodgingHoldInTx(
  tx: Tx,
  store_id: number,
  purpose: string,
  deadline: Date,
): Promise<void> {
  const reservation_id = reservationIdFromLodgingPurpose(purpose);
  if (reservation_id == null) return;
  await tx.lodging_reservations.updateMany({
    where: { id: reservation_id, store_id, status: 'tentative' },
    data: { hold_expires_at: deadline, updated_at: new Date() },
  });
}
