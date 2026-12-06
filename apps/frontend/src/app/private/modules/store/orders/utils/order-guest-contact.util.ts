interface GuestContactSource {
  contact_name?: string | null;
  contact_phone?: string | null;
  users?: { first_name?: string | null; last_name?: string | null; phone?: string | null } | null;
}

const norm = (value?: string | null): string => (value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();

/**
 * Contact a guest typed at checkout, shown only when it differs from the
 * linked customer profile (the profile is never overwritten with it).
 * Returns null when there is nothing new to show.
 */
export function orderGuestContactLine(order: GuestContactSource | null | undefined): string | null {
  if (!order) return null;
  const name = order.contact_name?.trim() || '';
  const phone = order.contact_phone?.trim() || '';
  const profileName = [order.users?.first_name, order.users?.last_name].filter(Boolean).join(' ');
  const nameDiffers = !!name && norm(name) !== norm(profileName);
  const phoneDiffers = !!phone && norm(phone) !== norm(order.users?.phone);
  if (!nameDiffers && !phoneDiffers) return null;
  return [name, phone].filter(Boolean).join(' · ');
}
