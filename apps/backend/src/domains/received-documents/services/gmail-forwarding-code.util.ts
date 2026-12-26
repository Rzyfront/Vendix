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

/** Hosts de Google que sirven la confirmación de reenvío. Coincidencia exacta, sin subdominios. */
const GMAIL_CONFIRM_HOSTS = new Set(['mail-settings.google.com', 'mail.google.com', 'isolated.mail.google.com']);
/** `vf-` confirma el reenvío. El mismo correo trae otro enlace `uf-` que lo CANCELA: nunca se acepta. */
const GMAIL_CONFIRM_PATH = /^\/mail\/(?:u\/\d+\/)?vf-[^/]+$/;
const MAX_LINK_LENGTH = 2048;

/** Enlace normalizado si es la confirmación de reenvío de Google; `null` en cualquier otro caso. */
export function normalizeGmailForwardingLink(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > MAX_LINK_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  const safe =
    url.protocol === 'https:' &&
    !url.port &&
    !url.username &&
    !url.password &&
    GMAIL_CONFIRM_HOSTS.has(url.hostname) &&
    GMAIL_CONFIRM_PATH.test(url.pathname);
  return safe ? url.href : null;
}

/**
 * Enlace de confirmación de un correo de Gmail que no trae código, o `null` si
 * no hay exactamente uno. Quien llama ya validó que el remitente es Google.
 * Solo se extrae para mostrarlo: Vendix nunca lo abre.
 */
export function extractGmailForwardingLink(content: string): string | null {
  if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) return null;
  const links = new Set<string>();
  for (const [candidate] of content.matchAll(/https:\/\/[^\s"'<>]+/gi)) {
    const url = candidate.replace(/&amp;/gi, '&').replace(/[.,;)]+$/, '');
    // mailparser escribe los enlaces HTML como `texto [url]`: ese `]` final sobra.
    const wrapped = url.endsWith(']') && url.split(']').length > url.split('[').length;
    const link = normalizeGmailForwardingLink(wrapped ? url.slice(0, -1) : url);
    if (link) links.add(link);
  }
  return links.size === 1 ? [...links][0] : null;
}
