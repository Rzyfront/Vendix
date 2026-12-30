/**
 * Marketing opt-out keywords of inbound WhatsApp messages (PLAN-CRM §5.1.6).
 * The whole message must be the keyword (case, accents, spaces and trailing
 * punctuation aside), so "no más rápido, por favor" never unsubscribes.
 */
export const OPT_OUT_KEYWORDS: ReadonlySet<string> = new Set([
  'STOP',
  'BAJA',
  'PARAR',
  'SALIR',
  'NO MAS',
  'DAR DE BAJA',
  'CANCELAR SUSCRIPCION',
  'UNSUBSCRIBE',
  // QUI-1217: Meta's marketing opt-out quick reply and common variants.
  'DETENER PROMOCIONES',
  'STOP PROMOTIONS',
  'NO MAS PROMOCIONES',
  'NO MAS MENSAJES',
]);

/** A longer message is never an opt-out keyword. */
export const OPT_OUT_MAX_LENGTH = 40;

export function isOptOutKeyword(text: string | null | undefined): boolean {
  if (!text || text.length > OPT_OUT_MAX_LENGTH) return false;
  const normalized = text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return OPT_OUT_KEYWORDS.has(normalized);
}
