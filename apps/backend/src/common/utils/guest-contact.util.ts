import { normalizeEmail } from './email.util';
import { normalizeNit } from './nit.util';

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

/** Document columns of `orders` (see migration 20270224090000). */
export interface GuestDocumentColumns {
  contact_document_type: string | null;
  contact_document_number: string | null;
}

/**
 * Document a visitor typed at a guest checkout, shaped for the order row. It
 * is contact data only: never copied onto an existing customer's profile and
 * never used as the invoice acquirer (guest orders are invoiced to Consumidor
 * Final unless the buyer sends «Datos de factura», see
 * `orders.is_guest_checkout`). A NIT keeps only its
 * number (the DIAN derives the verification digit from it). Returns null when
 * no number was typed.
 */
export function toGuestDocumentColumns(
  guest:
    | { document_type?: string | null; document_number?: string | null }
    | null
    | undefined,
): GuestDocumentColumns | null {
  if (!guest) return null;
  const type = guest.document_type?.trim().toUpperCase().slice(0, 10) || null;
  const raw = guest.document_number?.trim() ?? '';
  const number =
    (type === 'NIT' || type === '31'
      ? normalizeNit(raw).number
      : raw.toUpperCase().replace(/[\s\-.]/g, '')
    ).slice(0, 50) || null;
  if (!number) return null;
  return { contact_document_type: type, contact_document_number: number };
}
