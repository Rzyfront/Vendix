import { normalizeEmail } from './email.util';

/** Contact columns of `orders` and `bookings` (see migration 20270222090000). */
export interface GuestContactColumns {
  contact_name: string | null;
  contact_phone: string | null;
  contact_email: string | null;
}

/**
 * What a visitor typed at a guest checkout/booking, shaped for the order and
 * booking rows. It is never copied onto an existing customer's profile: the
 * store sees it on the order and in the agenda even when it differs from the
 * profile. Returns null when nothing was typed. Values are cut to the column
 * limits (200/40/255).
 */
export function toGuestContactColumns(
  guest:
    | {
        name?: string | null;
        first_name?: string | null;
        last_name?: string | null;
        email?: string | null;
        phone?: string | null;
      }
    | null
    | undefined,
): GuestContactColumns | null {
  if (!guest) return null;
  const name =
    (guest.name ?? [guest.first_name, guest.last_name].filter(Boolean).join(' '))
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 200) || null;
  const phone = guest.phone?.replace(/\s+/g, '').slice(0, 40) || null;
  const email = guest.email?.trim()
    ? normalizeEmail(guest.email).slice(0, 255)
    : null;
  if (!name && !phone && !email) return null;
  return { contact_name: name, contact_phone: phone, contact_email: email };
}
