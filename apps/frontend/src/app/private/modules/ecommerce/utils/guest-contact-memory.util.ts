import type { GuestCheckoutData } from '../components/guest-checkout-data-modal/guest-checkout-data-modal.component';

/**
 * Nombre y teléfono (y correo) del comprador invitado recordados en este
 * navegador. El origen ya es la tienda (subdominio/dominio propio), así que
 * no se mezclan entre tiendas. Solo contacto: nunca documento ni
 * consentimientos.
 *
 * Vence a los {@link GUEST_CONTACT_TTL_DAYS} días desde que se guardó y se
 * borra al iniciar o cerrar sesión (`CartService`). Antes de pedir con lo
 * recordado, el botón de WhatsApp pregunta «¿Eres tú?» (equipo compartido).
 */
export const GUEST_CONTACT_STORAGE_KEY = 'vendix_guest_contact';

/** Plazo del recuerdo: 90 días desde la última vez que el comprador lo dio. */
export const GUEST_CONTACT_TTL_DAYS = 90;
const TTL_MS = GUEST_CONTACT_TTL_DAYS * 24 * 60 * 60 * 1000;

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

/** Lo recordado (vacío si no hay, venció o el almacenamiento falla). */
export function readGuestContact(now: number = Date.now()): GuestContact {
  try {
    const raw = localStorage.getItem(GUEST_CONTACT_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== 'object') return {};
    const source = parsed as Record<string, unknown>;
    const savedAt = source['saved_at'];
    if (typeof savedAt !== 'number' || now - savedAt > TTL_MS) {
      forgetGuestContact();
      return {};
    }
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
    localStorage.setItem(
      GUEST_CONTACT_STORAGE_KEY,
      JSON.stringify({ ...next, saved_at: Date.now() }),
    );
  } catch {
    /* sin almacenamiento: solo se pierde el recuerdo */
  }
}

/** Olvida lo recordado (sesión iniciada/cerrada, «No soy yo» o vencido). */
export function forgetGuestContact(): void {
  try {
    localStorage.removeItem(GUEST_CONTACT_STORAGE_KEY);
  } catch {
    /* sin almacenamiento: no hay nada que borrar */
  }
}

/** «Ana Pérez · 300•••4567» para confirmar sin mostrar el número completo. */
export function describeGuestContact(data: GuestContact): string {
  const name = `${data.first_name ?? ''} ${data.last_name ?? ''}`.trim();
  const digits = (data.phone ?? '').replace(/\D/g, '');
  const phone =
    digits.length >= 7 ? `${digits.slice(0, 3)}•••${digits.slice(-4)}` : '';
  return [name, phone].filter(Boolean).join(' · ');
}
