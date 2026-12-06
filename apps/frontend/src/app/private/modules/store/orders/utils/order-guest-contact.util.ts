interface GuestContactSource {
  contact_name?: string | null;
  contact_phone?: string | null;
  contact_email?: string | null;
  contact_document_type?: string | null;
  contact_document_number?: string | null;
  is_guest_checkout?: boolean | null;
  users?: {
    first_name?: string | null;
    last_name?: string | null;
    phone?: string | null;
    email?: string | null;
  } | null;
}

/** What a guest typed at checkout, as shown in the order detail. */
export interface OrderGuestContact {
  name: string | null;
  phone: string | null;
  email: string | null;
  /** Type and number as typed, e.g. `CC 1020304050` (contact data only). */
  document: string | null;
  /** Contact fields (nombre, teléfono, correo) that differ from the profile. */
  differences: string[];
  /** Guest checkout order: invoiced to Consumidor Final unless the buyer sends «Datos de factura». */
  invoices_to_final_consumer: boolean;
}

const norm = (value?: string | null): string => (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const clean = (value?: string | null): string | null => value?.trim() || null;
/** Phone digits without the Colombian country code: `+57 300 111 2233` ≡ `3001112233`. */
const normPhone = (value?: string | null): string => {
  const digits = (value ?? '').replace(/\D/g, '');
  return digits.length === 12 && digits.startsWith('57') ? digits.slice(2) : digits;
};

/**
 * Contact a guest typed at checkout (name, phone, email, document). The
 * customer profile is never overwritten with it and it is never used to
 * invoice: an order placed without a session is invoiced to Consumidor
 * Final unless the buyer sends «Datos de factura». Returns null for logged-in or POS orders.
 */
export function orderGuestContact(order: GuestContactSource | null | undefined): OrderGuestContact | null {
  if (!order) return null;
  const name = clean(order.contact_name);
  const phone = clean(order.contact_phone);
  const email = clean(order.contact_email);
  const documentNumber = clean(order.contact_document_number);
  const isGuest = order.is_guest_checkout === true;
  if (!isGuest && !name && !phone && !email && !documentNumber) return null;

  const profile = order.users;
  const profileName = [profile?.first_name, profile?.last_name].filter(Boolean).join(' ');
  const differences: string[] = [];
  if (name && norm(name) !== norm(profileName)) differences.push('nombre');
  if (phone && normPhone(phone) !== normPhone(profile?.phone)) differences.push('teléfono');
  if (email && norm(email) !== norm(profile?.email)) differences.push('correo');

  return {
    name,
    phone,
    email,
    document: documentNumber
      ? [clean(order.contact_document_type), documentNumber].filter(Boolean).join(' ')
      : null,
    differences,
    invoices_to_final_consumer: isGuest,
  };
}
