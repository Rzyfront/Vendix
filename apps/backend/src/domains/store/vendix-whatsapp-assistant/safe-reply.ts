/** WhatsApp corta en 4096; se deja aire para el nombre de la tienda. */
const MAX_REPLY = 3800;
const HIDDEN = '[oculto]';

/**
 * Última barrera antes de que una respuesta de la IA salga por WhatsApp: nada
 * de correos, celulares, identificaciones, tarjetas, cuentas ni enlaces, aunque
 * el modelo los incluya. La plata se escribe con «$», así que no se confunde.
 */
export function safeReply(text: string): string {
  const clean = text
    .replace(/\[([^\]]+)\]\((?:[^()\s]|\([^()]*\))+\)/g, '$1')
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, HIDDEN)
    // Tarjeta en grupos.
    .replace(/(?<![\d$.,])\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}(?!\d)/g, HIDDEN)
    // Celular de Colombia, con o sin indicativo.
    .replace(/(?<![\w$.,]|\$ )(?:\+?57[ -]?)?3\d{2}[ -]?\d{3}[ -]?\d{2}[ -]?\d{2}(?![\d.,]\d|\d)/g, HIDDEN)
    // «NIT 900.123.456-7», «cédula 1.020.304.567».
    .replace(
      /\b(nit|rut|c\.?\s?c\.?|c[ée]dula|documento|identificaci[óo]n|pasaporte|cuenta)(\s*(?:n[úu]mero|no\.?|n[.°º]+|:|es|de ahorros|corriente))*\s*:?\s*\d[\d.\- ]{4,}\d/gi,
      `$1 ${HIDDEN}`,
    )
    // Cualquier otro número largo sin separadores y sin «$».
    .replace(/(?<![\w$.,-]|\$ )\d{8,}(?:-\d)?(?![\w])/g, HIDDEN)
    // Formato de WhatsApp.
    .replace(/^#{1,6}\s+(.+)$/gm, '*$1*')
    .replace(/\*\*(.+?)\*\*/g, '*$1*')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (clean.length <= MAX_REPLY) return clean;
  const cut = clean.slice(0, MAX_REPLY);
  return `${cut.slice(0, Math.max(cut.lastIndexOf('\n'), cut.lastIndexOf(' '), MAX_REPLY - 200))}…`;
}
