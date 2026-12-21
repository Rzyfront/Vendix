import { GuestCheckoutData } from '../components/guest-checkout-data-modal/guest-checkout-data-modal.component';

/**
 * Nombre y teléfono (y correo) del comprador invitado recordados en este
 * navegador. El origen ya es la tienda (subdominio/dominio propio), así que
 * no se mezclan entre tiendas. Solo contacto: nunca documento ni
 * consentimientos.
 */
export const GUEST_CONTACT_STORAGE_KEY = 'vendix_guest_contact';

type GuestContact = Pick<
  GuestCheckoutData,
  'first_name' | 'last_name' | 'email' | 'phone'
>;

const FIELDS: ReadonlyArray<keyof GuestContact> = [
  'first_name',
  'last_name',
  'email',
  'phone',
];

/** Teléfono utilizable: al menos 7 dígitos. */
export function isUsableGuestPhone(phone: string | null | undefined): boolean {
  return (phone ?? '').replace(/\D/g, '').length >= 7;
}

/** Hay lo mínimo para pedir sin preguntar: nombre y teléfono válidos. */
export function hasGuestNameAndPhone(
  data: GuestCheckoutData | null | undefined,
): boolean {
  return !!data?.first_name?.trim() && isUsableGuestPhone(data.phone);
}

/** Lo recordado (vacío si no hay o el almacenamiento falla). */
export function readGuestContact(): GuestContact {
  try {
    const raw = localStorage.getItem(GUEST_CONTACT_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object') return {};
    const source = parsed as Record<string, unknown>;
    const out: GuestContact = {};
    for (const key of FIELDS) {
      const value = source[key];
      if (typeof value === 'string' && value.trim()) out[key] = value.trim();
    }
    return out;
  } catch {
    return {};
  }
}

/** Recuerda lo que el comprador escribió; lo vacío no borra lo anterior. */
export function rememberGuestContact(
  data: GuestCheckoutData | null | undefined,
): void {
  if (!data) return;
  const next: GuestContact = { ...readGuestContact() };
  let changed = false;
  for (const key of FIELDS) {
    const value = data[key]?.trim();
    if (value) {
      next[key] = value;
      changed = true;
    }
  }
  if (!changed) return;
  try {
    localStorage.setItem(GUEST_CONTACT_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* sin almacenamiento: solo se pierde el recuerdo */
  }
}
