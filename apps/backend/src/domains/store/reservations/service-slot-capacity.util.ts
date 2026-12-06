import { booking_mode_enum } from '@prisma/client';
import { Span } from '@common/utils/schedule-window.util';

/**
 * Ticket B (agenda híbrida) — the professional is optional: `free_booking`
 * never asks for one, `hybrid` lets the person choose one or book without it.
 * `provider_required` (and an unknown/legacy null mode) keeps the professional.
 */
export function isProviderOptional(mode: booking_mode_enum | string | null | undefined): boolean {
  return mode === booking_mode_enum.free_booking || mode === booking_mode_enum.hybrid;
}

/**
 * Ticket B — the most bookings that run at the same time at any instant of
 * `slot` (half-open spans, so back-to-back bookings never stack). Counting
 * every overlapping booking would read two bookings at 08:00-08:30 and
 * 08:30-09:00 as two seats taken in an 08:00-09:00 slot, when only one is.
 */
export function peakOverlap(bookings: Span[], slot: Span): number {
  const inside = bookings
    .filter((b) => b.startMin < slot.endMin && b.endMin > slot.startMin)
    .map((b) => ({ startMin: Math.max(b.startMin, slot.startMin), endMin: Math.min(b.endMin, slot.endMin) }));
  let peak = 0;
  for (const point of inside) {
    const atPoint = inside.filter((b) => b.startMin <= point.startMin && b.endMin > point.startMin).length;
    if (atPoint > peak) peak = atPoint;
  }
  return peak;
}
