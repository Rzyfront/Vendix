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
} as const;

export interface PersonName {
  first_name: string | null;
  last_name: string | null;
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
    .toLowerCase();
}

const HTML = [/<\s*\/?\s*[a-z!][^<>]*>/, /<\s*(script|iframe|img|svg|style|object|embed|link|meta)\b/, /&(lt|gt|#\d+|#x[0-9a-f]+);/];
const EMAIL = [
  /@\s*[a-z][\w.]+/,
  /[([]\s*(at|arroba)\s*[)\]]/,
  /\barroba\s+[\w-]+\s*(\.|\bpunto\b|\bdot\b)\s*[a-z]{2,}/,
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
const DOCUMENT =
  /\b(cc|c\.\s?c\.?|cedula|nit|pasaporte|dni|tarjeta de identidad)[^a-z0-9]{0,6}(?:(?:numero|nro|num|no|es|de|la|mi|n)\b[^a-z0-9]{0,4}){0,3}[a-z]{0,3}\d(?:[.\-\s]?\d){4,}/;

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
const PESOS = /\s*(?:de\s+)?(?:pesos|cop)\b/.source;
const MONEY = [
  // «$ 300.123 4567» no es plata; «$ 1.250.000 3 veces» y «$ 35.000 45.000» sí.
  new RegExp(`\\$\\s?${GROUPED}(?![.,]?\\d)(?!\\s\\d{3,}(?![.,]\\d{3}))`, 'g'),
  new RegExp(`\\$\\s?${UNGROUPED}(?![.,]?\\d)(?!\\s\\d)`, 'g'),
  new RegExp(`(?<![\\d.,])${GROUPED}${PESOS}`, 'g'),
  new RegExp(`(?<![\\d.,]|\\d\\s)${UNGROUPED}${PESOS}`, 'g'),
  // Uno o varios seguidos, sin otras cifras pegadas: «50.000 30.000», no «300.000 0000».
  new RegExp(
    `(?<!\\d[\\s.,\\-_()/*+]{0,3})${ROUND}(?:(?:\\s|\\s?[-+/]\\s?)${ROUND})*(?![\\s.,\\-_()/*+]{0,3}\\d)`,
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
export function communityTextProblem(text: string, author?: PersonName | null): string | null {
  if (!text) return COMMUNITY_TEXT_PROBLEMS.empty;
  const probe = plain(text);
  const has = (patterns: RegExp[]) => patterns.some((pattern) => pattern.test(probe));
  if (has(HTML)) return COMMUNITY_TEXT_PROBLEMS.html;
  if (has(EMAIL)) return COMMUNITY_TEXT_PROBLEMS.email;
  if (has(LINK)) return COMMUNITY_TEXT_PROBLEMS.link;
  const digits = withoutDates(probe).replace(
    /\b(cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\b/g,
    (word) => NUMBER_WORDS[word],
  );
  // El documento va antes de quitar la plata: «cc 10.001.000 pesos» sigue siendo una cédula.
  if (DOCUMENT.test(digits) || LONG_NUMBER.test(withoutMoney(digits)))
    return COMMUNITY_TEXT_PROBLEMS.number;
  return mentionsFullName(text, author) ? COMMUNITY_TEXT_PROBLEMS.name : null;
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

/** Limpia, mide y filtra. Lanza la frase para la persona. */
export function readCommunityText(raw: string, max: number, author?: PersonName | null): string {
  const text = cleanCommunityText(raw);
  const problem =
    text.length > max
      ? `Es muy largo: puedes escribir hasta ${max} caracteres.`
      : communityTextProblem(text, author);
  if (problem) throw new VendixHttpException(ErrorCodes.SYS_VALIDATION_001, problem);
  return text;
}
