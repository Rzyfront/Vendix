import type { Prisma } from '@prisma/client';
import { bookingMinuteSpan } from '@common/utils/schedule-window.util';
import { termsBelongTo, termsDurationMinutes } from './booking-offer.util';

export interface AcceptedStationBooking {
  stationId: number;
  /** Length the booking was made with; null when it was never fixed. */
  minutes: number | null;
}

/**
 * QUI-1413 — booking with frozen station terms that is being moved: it keeps its station, even when the station
 * stopped selling that service, and its own length, even when the service lasts something else today. Null for
 * any other booking. Read it before writing the new time: the length comes from the stored start and end.
 */
export async function acceptedStationBooking(
  client: Pick<Prisma.TransactionClient, 'service_allocations'>,
  args: { storeId: number; productId: number; bookingId: number },
): Promise<AcceptedStationBooking | null> {
  const allocation = await client.service_allocations.findFirst({
    where: { store_id: args.storeId, booking_id: args.bookingId },
    orderBy: { id: 'desc' },
    select: {
      station_id: true,
      station_terms: true,
      booking: { select: { date: true, end_date: true, start_time: true, end_time: true, is_open_ended: true } },
    },
  });
  if (!allocation || !termsBelongTo(allocation.station_terms, args.productId)) return null;
  return {
    stationId: allocation.station_id,
    minutes: (allocation.booking && bookedMinutes(allocation.booking)) ?? termsDurationMinutes(allocation.station_terms),
  };
}

/** Minutes between the stored start and end; null for a booking without an agreed end. */
export function bookedMinutes(booking: {
  date: Date;
  end_date: Date | null;
  start_time: string;
  end_time: string;
  is_open_ended?: boolean | null;
}): number | null {
  if (booking.is_open_ended) return null;
  const span = bookingMinuteSpan(booking, booking.date.toISOString().slice(0, 10));
  return span.endMin - span.startMin;
}
