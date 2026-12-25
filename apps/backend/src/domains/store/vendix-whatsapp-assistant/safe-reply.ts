/** WhatsApp corta en 4096; se deja aire para el nombre de la tienda. */
const MAX_REPLY = 3800;
export const HIDDEN = '[oculto]';

/** Un código, una referencia o una factura se dictan con todos sus dígitos: no son un dato personal. */
const PRODUCT_CODE =
  /(?:c[óo]digo(?: de barras| del? producto)?|sku|ean|referencia|ref\.?|factura(?: del proveedor)?|gu[íi]a)(?: es)?\s*[:#]?\s*(?:[\w-]+ → )?$/i;
/** «Seriales de Nevera: 351…, 352…»: la lista que escribe el resumen de una compra. */
const SERIALS = /^• Seriales de [^:\n]+: (?:[\w-]+, )*$/;
/** Plata que el modelo escribió sin «$». */
const AMOUNT_BEFORE =
  /(?:vend(?:iste|ieron|imos|ido)|ventas?|total(?:es)?|ingresos?|recaudaste|ganaste|impuestos|monto|valor|precio|costo|saldo)(?: (?:hoy|ayer|en total|un total de|por|de|es|son|fue|fueron))*\s*:?\s*$/i;
const AMOUNT_AFTER = /^\s*(?:pesos|cop)\b/i;

export const isHidden = (text: string): boolean => text.includes(HIDDEN);

function hideNumber(match: string, offset: number, text: string): string {
  const before = text.slice(Math.max(0, offset - 60), offset);
  return PRODUCT_CODE.test(before) || SERIALS.test(text.slice(text.lastIndexOf('\n', offset) + 1, offset)) ? match : HIDDEN;
}

function hideLongNumber(match: string, offset: number, text: string): string {
  const before = text.slice(Math.max(0, offset - 60), offset);
  const amount = AMOUNT_BEFORE.test(before) || AMOUNT_AFTER.test(text.slice(offset + match.length));
  return amount ? match : hideNumber(match, offset, text);
}

/**
 * Última barrera antes de que una respuesta de la IA salga por WhatsApp: nada
 * de correos, teléfonos, identificaciones, tarjetas, cuentas ni enlaces, aunque
 * el modelo los incluya. La plata y los códigos de producto sí pasan.
 */
export function safeReply(text: string): string {
  const clean = text
    .replace(/\[([^\]]+)\]\((?:[^()\s]|\([^()]*\))+\)/g, '$1')
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, '')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, HIDDEN)
    // Tarjeta en grupos.
    .replace(/(?<![\d$.,])\d{4}([ -])\d{4}\1\d{4}\1\d{1,7}(?!\d)/g, HIDDEN)
    // Celular o fijo de Colombia, con o sin indicativo: «(300) 123 4567», «601 234 5678».
    .replace(
      /(?<![\w$.,]|\$ )(?:\+?57[ .-]?)?\(?(?:3\d{2}|60[1-8])\)?[ .-]{0,3}\d{3}[ .-]?\d{2}[ .-]?\d{2}(?![\d.,]\d|\d)/g,
      hideNumber,
    )
    // «NIT 900.123.456-7», «cédula del cliente: 1020304».
    .replace(
      /\b(nit|c[ée]dula|identificaci[óo]n|pasaporte)\b([^\d\n$]{0,40})\d[\d.\- ]{4,}\d/gi,
      `$1$2${HIDDEN}`,
    )
    .replace(
      /\b(rut|c\.?\s?c\.?|documento|cuenta)((?:\s*(?:n[úu]mero|no\.?|n[.°º]+|:|es|del? (?:cliente|titular|proveedor|identidad)|de ahorros|corriente)){0,4})\s*:?\s*\d[\d.\- ]{4,}\d/gi,
      `$1$2 ${HIDDEN}`,
    )
    // Cualquier otro número largo sin separadores y sin «$».
    .replace(/(?<![\w$.,-]|\$ )\d{8,}(?:-\d)?(?![\w])/g, hideLongNumber)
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
