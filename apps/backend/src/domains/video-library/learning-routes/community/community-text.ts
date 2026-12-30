import { ErrorCodes, VendixHttpException } from '../../../../common/errors';

/**
 * Filtro de lo que una persona escribe para todas las tiendas (QUI-1503). Lo que pasa
 * se guarda y se muestra siempre como texto. Cada rechazo explica qué quitar.
 */
export const COMMUNITY_TEXT_PROBLEMS = {
  empty: 'Escribe algo antes de enviar.',
  html: 'Escribe solo texto, sin código ni etiquetas.',
  email: 'Quita el correo o el usuario de redes: esto lo leen personas de otras tiendas.',
  link: 'Quita el enlace: aquí solo se puede escribir texto.',
  number:
    'Quita el teléfono, el documento o el número largo: esto lo leen personas de otras tiendas.',
  name: 'Quita tu nombre: los demás te ven solo con tu alias.',
  store: 'Quita el nombre de tu tienda: los demás te ven solo con tu alias.',
} as const;

export interface PersonName {
  first_name: string | null;
  last_name: string | null;
}
/** Quien escribe, con la tienda desde la que escribe. */
export interface CommunityAuthor extends PersonName {
  store_name?: string | null;
}

/** Una línea corta, para el cuerpo de un aviso. */
export const excerpt = (text: string, max = 140): string => {
  const line = text.replace(/\s+/g, ' ');
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};

const NUMBER_WORDS: Record<string, string> = {
  cero: '0', uno: '1', dos: '2', tres: '3', cuatro: '4', cinco: '5', seis: '6', siete: '7',
  ocho: '8', nueve: '9',
};

const NUMBERS_SAID = new RegExp(
  `\\b(?:${Object.keys(NUMBER_WORDS).join('|')})(?:\\s+(?:${Object.keys(NUMBER_WORDS).join('|')}))*\\b`,
  'g',
);

/** Sin caracteres invisibles ni de control; máximo una línea en blanco seguida. */
export function cleanCommunityText(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/\r\n?/g, '\n')
    .replace(/\p{Cc}/gu, (char) => (char === '\n' ? char : ' '))
    // La unión invisible (U+200D) se queda: arma emojis compuestos.
    .replace(/(?!\u200d)[\p{Cf}\p{Cs}\p{Co}]/gu, '')
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Letras y cifras tal como se leen: sin tildes, invisibles ni variantes de Unicode. */
function plain(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\p{M}\p{Cf}]/gu, '')
    // Los guiones que pone Word, y el signo menos, separan igual que el corriente.
    .replace(/[\p{Pd}\u2212]/gu, '-')
    .toLowerCase();
}

const HTML = [/<\s*\/?\s*[a-z!][^<>]*>/, /<\s*(script|iframe|img|svg|style|object|embed|link|meta)\b/, /&(lt|gt|#\d+|#x[0-9a-f]+);/];
const EMAIL = [
  /@\s*[a-z][\w.]+/,
  /[([]\s*(at|arroba)\s*[)\]]/,
  /\barroba\s+[\w-]+\s*(\.|\bpunto\b|\bdot\b)\s*[a-z]{2,}/,
  /\barroba\s+(gmail|hotmail|outlook|yahoo)\b/,
];
/**
 * Alcance: las terminaciones corrientes en la región, no todas las que existen. Lo que se
 * escape se pinta como texto que no se puede tocar, y Súper Admin puede ocultarlo.
 */
const LINK = [
  /\b(https?|ftp)\s*:\s*\/\//,
  /\bwww\s*\./,
  /[a-z0-9-]\.(com|co|net|org|edu|gov|info|biz|online|store|shop|site|io|app|dev|xyz|ly|link|tv|club|be|page|vip|top|pro|ai|ar|bo|br|cl|cr|ec|gt|hn|mx|pe|py|sv|us|uy)(?![a-z0-9])/,
  // Con espacios alrededor del punto: «example . com».
  /[a-z0-9-]\s{0,3}\.\s{0,3}(com|co|net|org)(?![a-z0-9])/,
  // «me», «la», «es» y «menú» también empiezan frase cuando falta el espacio («Fácil.Me gustó»):
  // son enlace si no sigue otra palabra o si antes se invita a entrar.
  /[a-z0-9-]\.(me|la|es|menu)(?![a-z0-9])(?![^\S\n]+["«“¿¡(]*[a-z0-9])/,
  /\b(sigue(me|nos) en|entra (a|en)|(compra|pide|busca)(me|nos)? en|visita(me|nos)?|mira|(mi|nuestra|nuestro) (pagina|web|tienda|link|enlace) (es|esta en)|pagina|web|link|enlace)[\s:]+[a-z0-9-]+\.(me|la|es|menu)(?![a-z0-9])/,
  /[a-z0-9-]\.[a-z]{2,}\/[a-z0-9]/,
  /\b(punto|dot)\s+(com|net|org|co)\b/,
];
/** Siete cifras o más, aunque vengan separadas por espacios, puntos o guiones. */
const LONG_NUMBER = /\p{Nd}(?:(?:,|[\s.\-_()/*+]{0,3})\p{Nd}){6,}/u;
/** Un celular o un fijo dictado por grupos: «300, 000, 0000». Otras listas con comas pasan. */
const SPACED_PHONE =
  /(?<!\d[\s,]{0,2})(?:3\d{2}|60\d)[\s.,:|·-]{1,3}\d{3}[\s.,:|·-]{1,3}\d{2}[\s.,:|·-]{0,3}\d{2}(?![\s,]{0,2}\d)/;
const DOCUMENT = [
  /\b(cc|c\.\s?c\.?|ce|c\.\s?e\.?|cedula|nit|pasaporte|dni|tarjeta de identidad)[^a-z0-9]{0,6}(?:(?:numero|nro|num|no|es|de|la|mi|n|ciudadania|extranjeria)\b[^a-z0-9]{0,4}){0,5}[a-z]{0,3}\d(?:[.\-\s]?\d){4,}/,
  // «documento» también es una factura: pide seis cifras y que no sean plata.
  /\b(documento|identificacion)[^a-z0-9$]{0,6}(?:(?:numero|nro|num|no|es|de|la|mi|n|identidad|identificacion)\b[^a-z0-9$]{0,4}){0,5}\d(?:[.\-\s]?\d){5,}(?![.\-\s]?\d|\s*(?:de\s+)?(?:pesos|cop)\b)/,
];

/**
 * Un monto de hasta nueve cifras, con o sin centavos. Con diez ya puede ser un celular o
 * una cédula, aunque lleve «$» o «pesos».
 */
const GROUPED =
  /\d{1,3}(?:(?:\.\d{3}){1,2}(?:,\d{1,2})?|(?:,\d{3}){1,2}(?:\.\d{1,2})?)/.source;
/** Sin separar los miles, con más cifras al lado puede ser un pedazo de teléfono. */
const UNGROUPED = /(?:\d{1,7}[.,]\d{1,2}|\d{1,8})/.source;
/** Miles o millones cerrados («50.000», «1.250.000»): se leen como plata aunque no lo digan. */
const ROUND = /[1-9](?:\d{0,2}\.000(?:\.000)?|\.\d{3}\.000|\d{0,2},000(?:,000)?|,\d{3},000)/.source;
/** Siete cifras bien agrupadas («1.250.500»): con ocho ya tiene la forma de una cédula. */
const MILLIONS = /[1-9](?:\.\d{3}\.\d{3}|,\d{3},\d{3})/.source;
const CENTS = /(?:(?<=\.\d{3}),\d{2}|(?<=,\d{3})\.\d{2})?/.source;
/** Justo antes de la cifra, dice que es un teléfono y no plata. */
const PHONE_WORD =
  /\b(?:tel|telefono|cel|celular|movil|fijo|whatsapp|wasap|llama(?:me|r)?|escribe(?:me)?|contacto|mi numero)[^a-z0-9]{0,4}(?:(?:numero|es|al?|el|mi)\b[^a-z0-9]{0,4}){0,3}/.source;
/** El número de una orden o factura. Con diez cifras ya puede ser un celular. */
const REFERENCE =
  /\b(?:orden|factura|pedido|remision|cotizacion|recibo)\s+(?:(?:numero|nro|num|no|n)\b[.°º]?\s*)?#?\s?(?:[a-z]{1,4}-?)?\d{1,9}(?![\s.,\-_()/*+]{0,3}\d)/g;
/** Como marca Vendix una orden: `POS-2026-0001`, `ORD2612290001` o `EC-261229-0001` (año, mes y día). */
const VENDIX_ORDER =
  /\b(?:pos-20\d{2}-\d{4,6}|(?:ord|[a-z][a-z0-9]{0,9}-)2\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])-?\d{4})(?![\s.,\-_()/*+]{0,3}\d)/g;
const PESOS = /\s*(?:de\s+)?(?:pesos|cop)\b/.source;
const MONEY = [
  // «$ 300.123 4567» no es plata; «$ 1.250.000 3 veces» y «$ 35.000 45.000» sí.
  new RegExp(`\\$\\s?${GROUPED}(?![.,]?\\d)(?!\\s\\d{3,}(?![.,]\\d{3}))`, 'g'),
  new RegExp(`\\$\\s?${UNGROUPED}(?![.,]?\\d)(?!\\s\\d)`, 'g'),
  new RegExp(`(?<![\\d.,])${GROUPED}${PESOS}`, 'g'),
  new RegExp(`(?<![\\d.,]|\\d\\s)${UNGROUPED}${PESOS}`, 'g'),
  // Uno o varios seguidos, sin otras cifras pegadas: «50.000 30.000», no «300.000 0000».
  new RegExp(
    `(?<!\\d[\\s.,\\-_()/*+]{0,3})${ROUND}${CENTS}(?:(?:\\s|\\s?[-+/]\\s?)${ROUND}${CENTS})*(?![\\s.,\\-_()/*+]{0,3}\\d)`,
    'g',
  ),
  // Lo mismo sin ser redondo: «1.250.500», si antes no dice que es un teléfono.
  new RegExp(
    `(?<!\\d[\\s.,\\-_()/*+]{0,3}|${PHONE_WORD})(?:${ROUND}|${MILLIONS})${CENTS}(?:(?:\\s|\\s?[-+/]\\s?)(?:${ROUND}|${MILLIONS})${CENTS})*(?![\\s.,\\-_()/*+]{0,3}\\d)`,
    'g',
  ),
];

/** La plata no es un dato personal: «$ 1.250.000», «80.000 pesos». */
const withoutMoney = (text: string): string =>
  MONEY.reduce((rest, pattern) => rest.replace(pattern, ' plata '), text);

/** Las fechas tampoco: «29/12/2026». */
function withoutDates(text: string): string {
  return text
    .replace(/(?<!\d)\d{1,2}([/-])\d{1,2}\1(?:19|20)\d{2}(?!\d)/g, ' fecha ')
    .replace(/(?<!\d)(?:19|20)\d{2}-\d{1,2}-\d{1,2}(?!\d)/g, ' fecha ');
}

/** La frase con el problema, o `null` si se puede publicar. `author`: quien escribe. */
export function communityTextProblem(text: string, author?: CommunityAuthor | null): string | null {
  if (!text) return COMMUNITY_TEXT_PROBLEMS.empty;
  const probe = plain(text);
  const has = (patterns: RegExp[]) => patterns.some((pattern) => pattern.test(probe));
  if (has(HTML)) return COMMUNITY_TEXT_PROBLEMS.html;
  if (has(EMAIL)) return COMMUNITY_TEXT_PROBLEMS.email;
  if (has(LINK)) return COMMUNITY_TEXT_PROBLEMS.link;
  // Las palabras seguidas forman un grupo: «tres cero cero, cero…» queda «300, 0…».
  const digits = withoutDates(probe).replace(NUMBERS_SAID, (group) =>
    group.replace(/[a-z]+\s*/g, (word) => NUMBER_WORDS[word.trim()]),
  );
  // El documento va antes de quitar la plata: «cc 10.001.000 pesos» sigue siendo una cédula.
  const rest = withoutMoney(digits).replace(VENDIX_ORDER, ' referencia ').replace(REFERENCE, ' referencia ');
  if (
    DOCUMENT.some((pattern) => pattern.test(digits)) ||
    LONG_NUMBER.test(rest) ||
    SPACED_PHONE.test(rest)
  )
    return COMMUNITY_TEXT_PROBLEMS.number;
  if (mentionsFullName(text, author)) return COMMUNITY_TEXT_PROBLEMS.name;
  return mentionsStore(text, author?.store_name) ? COMMUNITY_TEXT_PROBLEMS.store : null;
}

const words = (value: string): string[] =>
  plain(value)
    .split(/[^\p{L}\p{Nd}]+/u)
    .filter(Boolean);

/** Solo nombre Y apellido juntos: un nombre suelto puede ser una palabra cualquiera. */
export function mentionsFullName(text: string, person?: PersonName | null): boolean {
  const first = words(person?.first_name ?? '');
  const last = words(person?.last_name ?? '');
  if (!first.length || !last.length) return false;
  const said = ` ${words(text).join(' ')} `;
  // «Ana María Pérez Gómez», «Ana Pérez Gómez» o «Ana Pérez».
  return [first.join(' '), first[0]].some((name) => said.includes(` ${name} ${last[0]} `));
}

const LINKING_WORDS = new Set(['a', 'al', 'de', 'del', 'el', 'en', 'la', 'las', 'los', 'mi', 'mis', 'tu', 'y']);
const PLACE_WORDS = new Set([
  'almacen', 'bar', 'cafe', 'cafeteria', 'comidas', 'negocio', 'panaderia', 'restaurante', 'rapidas',
  'tienda', 'tiendas', 'virtual',
]);

/**
 * El nombre completo de la tienda, si tiene dos palabras propias o más. «Mi Tienda», «La Mesa»
 * o «Café Bar» son frases corrientes y no se frenan.
 */
export function mentionsStore(text: string, storeName?: string | null): boolean {
  const name = words(storeName ?? '');
  const own = name.filter((word) => !LINKING_WORDS.has(word));
  if (own.length < 2 || own.every((word) => PLACE_WORDS.has(word))) return false;
  return ` ${words(text).join(' ')} `.includes(` ${name.join(' ')} `);
}

/** Limpia, mide y filtra. Lanza la frase para la persona. */
export function readCommunityText(raw: string, max: number, author?: CommunityAuthor | null): string {
  const text = cleanCommunityText(raw);
  const problem =
    text.length > max
      ? `Es muy largo: puedes escribir hasta ${max} caracteres.`
      : communityTextProblem(text, author);
  if (problem) throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, problem);
  return text;
}
