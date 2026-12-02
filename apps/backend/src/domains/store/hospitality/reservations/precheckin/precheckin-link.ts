import { randomBytes } from 'crypto';
import { dateOnlyString } from '@common/utils/store-timezone.util';
import type { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';

/** Statuses whose online check-in link still works (stay ahead or in progress). */
export const PRECHECKIN_OPEN_STATUSES = ['tentative', 'confirmed', 'checked_in'];

/** Storefront path of the online check-in page. */
export const PRECHECKIN_PATH = 'pre-registro';

/** Unguessable link token (192 bits, URL-safe). */
export function newPrecheckinToken(): string {
  return randomBytes(24).toString('base64url');
}

/**
 * Hospitality Suite (H8.1) — the online check-in link works while the stay is
 * ahead or in progress: it expires once the guest checks out (or the stay is
 * cancelled / no-show) and, if nobody checks the guest out, after the
 * departure day in the store's calendar.
 */
export function precheckinLinkOpen(
  reservation: { status: string; departure_date: Date },
  storeToday: string,
): boolean {
  if (!PRECHECKIN_OPEN_STATUSES.includes(reservation.status)) return false;
  return storeToday <= dateOnlyString(reservation.departure_date);
}

/**
 * The online store's primary domain or, for a hotel with only a Booking
 * page, its active booking domain (S10). Only those two apps serve the guest
 * pages (`/pre-registro`, `/calificar-estadia`, `/hotel/reserva/:id`).
 */
export async function findGuestDomain(prisma: StorePrismaService, store_id: number) {
  const storefront = await prisma.domain_settings.findFirst({
    where: { store_id, domain_type: 'ecommerce', status: 'active', is_primary: true },
    orderBy: { updated_at: 'desc' },
    select: { hostname: true },
  });
  if (storefront) return storefront;
  return prisma.domain_settings.findFirst({
    where: { store_id, app_type: 'STORE_BOOKING', status: 'active' },
    orderBy: [{ is_primary: 'desc' }, { updated_at: 'desc' }],
    select: { hostname: true },
  });
}

/** `https://<hostname>` without a trailing slash. */
export function guestBaseUrl(hostname: string): string {
  const base = /^https?:\/\//.test(hostname) ? hostname : `https://${hostname}`;
  return base.replace(/\/+$/, '');
}
