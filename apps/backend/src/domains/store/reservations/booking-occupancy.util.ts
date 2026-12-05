import { Prisma, booking_status_enum, order_state_enum } from '@prisma/client';

/**
 * QUI-1151 — single definition of "this booking occupies its professional or
 * station". A booking stops occupying the agenda when it is cancelled OR when
 * the order it belongs to is cancelled: a booking kept alive by its deposit
 * after the order was cancelled, or a legacy row the order cascade never
 * reached, must not block another customer at that time.
 *
 * Every availability read (slots, providers for a slot, provider dates) and
 * every booking-time gate (create, reschedule, station allocation, late
 * payment recovery) composes these clauses instead of re-implementing them.
 */

/** Statuses that never occupy the agenda. */
export const NON_OCCUPYING_BOOKING_STATUSES: booking_status_enum[] = [booking_status_enum.cancelled];

/**
 * The booking has no order, or its order is not cancelled. Written as an
 * explicit `OR` (never `NOT` over the relation) so a booking without an order
 * is always kept: a negated relation filter over a NULL foreign key would drop
 * it in SQL.
 */
export const BOOKING_ORDER_NOT_CANCELLED: Prisma.bookingsWhereInput = {
  OR: [{ order_id: null }, { order: { is: { state: { not: order_state_enum.cancelled } } } }],
};

/**
 * Occupancy clauses for a `bookings` query. Spread it into a `where` that has
 * no `AND` key of its own (it brings `status` and `AND`); `extraStatuses` adds
 * statuses the caller also ignores (e.g. completed/no-show for legacy rows).
 */
export function occupyingBookingWhere(
  extraStatuses: booking_status_enum[] = [],
): Pick<Prisma.bookingsWhereInput, 'status' | 'AND'> {
  return {
    status: { notIn: [...NON_OCCUPYING_BOOKING_STATUSES, ...extraStatuses] },
    AND: [BOOKING_ORDER_NOT_CANCELLED],
  };
}

/**
 * Occupancy clause for a `service_allocations` query (push it into its `AND`
 * list): an allocation owned by a session, or by a booking that still occupies
 * the agenda. An allocation left active by a cancelled booking or by a booking
 * whose order was cancelled no longer blocks its station or professional.
 */
export const ALLOCATION_OF_OCCUPYING_BOOKING: Prisma.service_allocationsWhereInput = {
  OR: [
    { booking_id: null },
    {
      booking: {
        is: {
          status: { notIn: NON_OCCUPYING_BOOKING_STATUSES },
          ...BOOKING_ORDER_NOT_CANCELLED,
        },
      },
    },
  ],
};

/**
 * Inverse of {@link ALLOCATION_OF_OCCUPYING_BOOKING}: an allocation still in an
 * active state whose booking is cancelled or belongs to a cancelled order. The
 * station/provider exclusion constraints only look at the allocation state, so
 * these rows must be released before inserting an overlapping allocation;
 * otherwise the insert fails with 23P01 although every read reports it free.
 * Session-owned rows (`booking_id` NULL) never match.
 */
export const ALLOCATION_OF_NON_OCCUPYING_BOOKING: Prisma.service_allocationsWhereInput = {
  booking: {
    is: {
      OR: [
        { status: { in: NON_OCCUPYING_BOOKING_STATUSES } },
        { order: { is: { state: order_state_enum.cancelled } } },
      ],
    },
  },
};

/**
 * Leaves one booking out of an occupancy read (the booking being rescheduled
 * keeps its own time free). For allocations it keeps session-owned rows: a
 * plain `booking_id: { not }` would drop the NULL owners in SQL.
 */
export function allocationNotOfBooking(bookingId: number): Prisma.service_allocationsWhereInput {
  return { OR: [{ booking_id: null }, { booking_id: { not: bookingId } }] };
}
