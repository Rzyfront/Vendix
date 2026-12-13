/**
 * Reglas puras del correo de confirmación de reenvío de Gmail. Las comparten
 * el buzón de facturas (`DocumentEmailGmailCodeService`) y el buzón de avisos
 * bancarios (QUI-1197). No cambiar sin revisar ambos.
 */
export const GMAIL_FORWARDING_SENDER = 'forwarding-noreply@google.com';

const MAX_TEXT_BYTES = 256 * 1024;

/** Primer filtro: el texto parece una confirmación de reenvío. */
export function looksLikeGmailForwardingMail(text: unknown): text is string {
  return typeof text === 'string' && /forward|reenv[ií]o|confirmation|confirmaci[oó]n/i.test(text);
}

/**
 * Código de confirmación (6-12 dígitos) del texto, o `null` si el texto no
 * habla de reenvío, es demasiado grande o no hay exactamente un código.
 */
export function extractGmailForwardingCode(text: string): string | null {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) return null;
  if (!/forward|reenv[ií]o/i.test(text)) return null;
  const candidates = new Set(
    [...text.matchAll(/^\s*(?:confirmation code|c[oó]digo de confirmaci[oó]n)\s*[:\-]\s*(\d{6,12})(?!\d)\s*$/gim)].map((match) => match[1]),
  );
  return candidates.size === 1 ? [...candidates][0] : null;
}
