interface GuestContactSource {
  contact_name?: string | null;
  contact_phone?: string | null;
  contact_email?: string | null;
  contact_document_type?: string | null;
  contact_document_number?: string | null;
  users?: {
    first_name?: string | null;
    last_name?: string | null;
    phone?: string | null;
    email?: string | null;
    document_type?: string | null;
    document_number?: string | null;
  } | null;
}

/** What a guest typed at checkout, as shown in the order detail. */
export interface OrderGuestContact {
  name: string | null;
  phone: string | null;
  email: string | null;
  /** Type and number as typed, e.g. `CC 1020304050`. */
  document: string | null;
  /** Contact fields (nombre, teléfono, correo) that differ from the profile. */
  differences: string[];
  /** The profile has a document and the typed one is different (the invoice keeps the profile's). */
  document_differs: boolean;
  /** The order has a customer whose profile has no document: the invoice uses the typed one. */
  document_used_for_invoice: boolean;
}

const norm = (value?: string | null): string => (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const docKey = (value?: string | null): string => (value ?? '').toUpperCase().replace(/[^0-9A-Z]/g, '');
const clean = (value?: string | null): string | null => value?.trim() || null;
const isNit = (type?: string | null): boolean => ['NIT', '31'].includes((type ?? '').trim().toUpperCase());

/**
 * Same document? A NIT may carry its verification digit glued on one side
 * (a new guest profile keeps `9001234568`, the order keeps `900123456`), so
 * for a NIT one extra trailing digit is not a difference.
 */
function sameDocument(a: string, b: string, nit: boolean): boolean {
  if (a === b) return true;
  if (!nit) return false;
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  return long.length === short.length + 1 && long.startsWith(short) && /\d$/.test(long);
}

/**
 * Contact a guest typed at checkout (name, phone, email, document). The
 * customer profile is never overwritten with it; the detail shows it in a
 * short block and flags what differs from the profile. Returns null when the
 * order has no typed contact (logged-in or POS orders).
 */
export function orderGuestContact(order: GuestContactSource | null | undefined): OrderGuestContact | null {
  if (!order) return null;
  const name = clean(order.contact_name);
  const phone = clean(order.contact_phone);
  const email = clean(order.contact_email);
  const documentNumber = clean(order.contact_document_number);
  if (!name && !phone && !email && !documentNumber) return null;

  const profile = order.users;
  const profileName = [profile?.first_name, profile?.last_name].filter(Boolean).join(' ');
  const differences: string[] = [];
  if (name && norm(name) !== norm(profileName)) differences.push('nombre');
  if (phone && norm(phone) !== norm(profile?.phone)) differences.push('teléfono');
  if (email && norm(email) !== norm(profile?.email)) differences.push('correo');

  const profileDocument = docKey(profile?.document_number);
  const typedDocument = docKey(documentNumber);
  return {
    name,
    phone,
    email,
    document: documentNumber
      ? [clean(order.contact_document_type), documentNumber].filter(Boolean).join(' ')
      : null,
    differences,
    document_differs:
      !!typedDocument &&
      !!profileDocument &&
      !sameDocument(
        typedDocument,
        profileDocument,
        isNit(order.contact_document_type) || isNit(profile?.document_type),
      ),
    document_used_for_invoice: !!profile && !!typedDocument && !profileDocument,
  };
}
