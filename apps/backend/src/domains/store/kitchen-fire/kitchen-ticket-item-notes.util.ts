import { stripBookingMarker } from '@common/utils/booking-note-marker.util';

/**
 * QUI-1152 — the note of each ticket item, without the `[BOOKING:{...}]` marker
 * of a scheduled service, on every ticket of the payload, in place.
 *
 * New tickets already store the clean note (`kitchen-fire.service`), but tickets
 * fired before that fix kept the marker in `kitchen_ticket_items.notes`. Cleaning
 * on read means the KDS never shows that JSON. A note without the marker stays
 * as it is; a note that was only the marker becomes null.
 */
export function stripTicketItemBookingMarkers(root: unknown): void {
  const tickets = (Array.isArray(root) ? root : [root]).filter(Boolean) as Array<{
    items?: Array<{ notes?: string | null } | null> | null;
  }>;
  for (const ticket of tickets) {
    if (!Array.isArray(ticket.items)) continue;
    for (const item of ticket.items) {
      if (item && typeof item.notes === 'string' && item.notes.includes('[BOOKING:')) {
        item.notes = stripBookingMarker(item.notes) ?? null;
      }
    }
  }
}
