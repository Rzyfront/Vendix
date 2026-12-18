import type { KitchenTicket, KitchenTicketStatus } from '../interfaces';

/** Qué se puede anunciar. El orden es el de la lista de la configuración. */
export const KDS_VOICE_KINDS = [
  'new',
  'preparing',
  'ready',
  'delivered',
  'cancelled',
  'reverted',
  'delayed',
  'expired',
] as const;

export type KdsVoiceKind = (typeof KDS_VOICE_KINDS)[number];

/** Espejo de `KDS_VOICE_TEXT_MAX_LENGTH` (backend, `kds-voice.dto.ts`). */
export const KDS_PHRASE_MAX_LENGTH = 240;

const MAX_DISHES = 3;
const MAX_NAME_LENGTH = 40;

const NUMBER_WORDS = [
  'cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho',
  'nueve', 'diez', 'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis',
  'diecisiete', 'dieciocho', 'diecinueve', 'veinte',
];

const EVENT_WORDS: Record<Exclude<KdsVoiceKind, 'expired' | 'reverted'>, string> = {
  new: 'Nuevo',
  preparing: 'Preparando',
  ready: 'Listo',
  delivered: 'Entregado',
  cancelled: 'Cancelado',
  delayed: 'Demorado',
};

const REVERTED_TO: Partial<Record<KitchenTicketStatus, string>> = {
  pending: 'pendiente',
  in_preparation: 'preparación',
  ready: 'listo',
};

/** Palabras que solas no nombran a nadie: se dicen con la que sigue. */
const NAME_PREFIXES = new Set(['el', 'la', 'los', 'las', 'don', 'doña']);

/** Suelen ir seguidas del apellido, que no se dice: ese texto no se usa. */
const SURNAME_TITLES = new Set(['sr', 'sra', 'srta', 'señor', 'señora', 'señorita']);

/** Clientes genéricos del mostrador: equivalen a «sin cliente». */
const GENERIC_CUSTOMERS = new Set(['consumidor', 'cliente', 'mostrador', 'anónimo', 'anonimo']);

/**
 * Frase de un cambio de ticket: primero qué pasó, luego de quién es y, solo en
 * los nuevos, qué platos lleva.
 */
export function ticketPhrase(
  kind: Exclude<KdsVoiceKind, 'expired'>,
  ticket: KitchenTicket,
): string {
  // QUI-1278 — un ticket nuevo con líneas «Por entregar» no es un plato a preparar.
  if (kind === 'new' && hasDeliveryLines(ticket)) {
    const owner = ticketOwner(ticket);
    const toDeliver = dishList(ticket, true);
    const toPrepare = dishList(ticket, false);
    const text = toPrepare
      ? `Nuevo, ${owner}: ${toPrepare}. Por entregar: ${toDeliver}`
      : `Por entregar, ${owner}: ${toDeliver}`;
    return text.slice(0, KDS_PHRASE_MAX_LENGTH);
  }
  const what =
    kind === 'reverted'
      ? `De vuelta a ${REVERTED_TO[ticket.status] ?? 'un paso anterior'}`
      : EVENT_WORDS[kind];
  const head = `${what}, ${ticketOwner(ticket)}`;
  const dishes = kind === 'new' ? dishList(ticket) : '';
  return (dishes ? `${head}: ${dishes}` : head).slice(0, KDS_PHRASE_MAX_LENGTH);
}

/** ¿El ticket trae alguna línea que no se prepara (QUI-1278)? */
export function hasDeliveryLines(ticket: KitchenTicket): boolean {
  return (ticket.items ?? []).some((i) => i.is_delivery_only === true && i.status !== 'cancelled');
}

/** ¿Todas sus líneas son «Por entregar»? */
export function isDeliveryOnly(ticket: KitchenTicket): boolean {
  const items = ticket.items ?? [];
  return items.length > 0 && items.every((i) => i.is_delivery_only === true);
}

/** «Tres tickets vencidos»: todos los del cierre en una sola frase. */
export function expiredPhrase(count: number): string {
  const word = countWord(count, false);
  const text = count === 1 ? `${word} ticket vencido` : `${word} tickets vencidos`;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * De quién es: mesa o estación de servicio; si no, primer nombre o apodo del
 * cliente; si tampoco, el número corto del ticket. Nunca apellido, teléfono ni
 * dirección.
 */
export function ticketOwner(ticket: KitchenTicket): string {
  const table = cleanName(ticket.table?.name);
  if (table) return /^\d+$/.test(table) ? `mesa ${table}` : lowerFirst(table);

  const station = cleanName(ticket.order?.service_session?.station?.name);
  if (station) return /^estación/i.test(station) ? lowerFirst(station) : `estación ${station}`;

  const customer =
    shortCustomerName(ticket.order?.customer_alias) ||
    shortCustomerName(ticket.order?.users?.first_name);
  if (customer) return customer;

  return `pedido ${ticket.daily_number ?? ticket.id}`;
}

/** Hasta tres platos con su cantidad; si hay más, termina con «y dos más». */
function dishList(ticket: KitchenTicket, deliveryOnly?: boolean): string {
  // El mismo plato en dos líneas (una con nota, otra sin) se dice una vez.
  const quantities = new Map<string, number>();
  for (const item of ticket.items ?? []) {
    if (item.status === 'cancelled') continue;
    if (deliveryOnly !== undefined && (item.is_delivery_only === true) !== deliveryOnly) continue;
    const name = cleanName(item.product?.name);
    if (!name) continue;
    quantities.set(name, (quantities.get(name) ?? 0) + (Number(item.quantity) || 1));
  }

  const dishes = [...quantities];
  const spoken = dishes
    .slice(0, MAX_DISHES)
    .map(([name, quantity]) => dishWithQuantity(name, quantity));
  const rest = dishes.length - spoken.length;
  if (rest > 0) {
    return `${spoken.join(', ')} y ${rest === 1 ? 'uno' : countWord(rest, false)} más`;
  }
  const last = spoken.pop();
  if (!last) return '';
  return spoken.length ? `${spoken.join(', ')} y ${last}` : last;
}

function dishWithQuantity(name: string, quantity: number): string {
  const [first, ...others] = lowerFirst(name).split(' ');
  // «Papas fritas», «Tacos al pastor»: ya en plural, sin «una» ni «un» delante.
  if (quantity === 1 && /[ao]s$/i.test(first)) return [first, ...others].join(' ');
  // «Carne asada»: el género lo da la segunda palabra.
  const feminine =
    /(a|as|ción|sión|dad)$/i.test(first) || /^\p{L}+(ada|ida)$/iu.test(others[0] ?? '');
  const noun = quantity === 1 ? first : pluralize(first);
  return [countWord(quantity, feminine), noun, ...others].join(' ');
}

/** Solo los plurales seguros; una palabra de otro idioma se deja como está. */
function pluralize(word: string): string {
  if (/[aeiouáéó]$/i.test(word)) return `${word}s`;
  if (/ón$/i.test(word)) return word.replace(/ón$/i, 'ones');
  if (/z$/i.test(word)) return word.replace(/z$/i, 'ces');
  return word;
}

function countWord(value: number, feminine: boolean): string {
  if (value === 1) return feminine ? 'una' : 'un';
  return NUMBER_WORDS[value] ?? String(value).replace('.', ',');
}

function shortCustomerName(raw: string | null | undefined): string {
  // Fuera lo que no sea un nombre: un apodo puede traer teléfono o correo.
  const words = (raw ?? '')
    .split(/\s+/)
    .filter((word) => /^\p{L}[\p{L}'’.-]*$/u.test(word));
  if (!words.length || GENERIC_CUSTOMERS.has(words[0].toLowerCase())) return '';
  const first = words[0].toLowerCase().replace('.', '');
  if (SURNAME_TITLES.has(first)) return '';
  return words
    .slice(0, NAME_PREFIXES.has(first) ? 2 : 1)
    .map(withoutShouting)
    .join(' ')
    .slice(0, MAX_NAME_LENGTH);
}

/** «MARÍA» → «María»: en mayúsculas se deletrea. «JJ» y «DJ» sí son siglas. */
function withoutShouting(word: string): string {
  return /^[\p{Lu}'’-]{3,}$/u.test(word) ? word.charAt(0) + word.slice(1).toLowerCase() : word;
}

/** Sin símbolos, sin MAYÚSCULAS sostenidas (se deletrean) y con largo acotado. */
function cleanName(raw: string | null | undefined): string {
  let name = (raw ?? '').replace(/[*_#`~<>|[\]{}]/g, ' ').replace(/\s+/g, ' ').trim();
  if (name.length > 4 && name === name.toUpperCase()) name = name.toLowerCase();
  if (name.length <= MAX_NAME_LENGTH) return name;
  const cut = name.slice(0, MAX_NAME_LENGTH + 1);
  const space = cut.lastIndexOf(' ');
  return cut.slice(0, space > 0 ? space : MAX_NAME_LENGTH);
}

/** «Mesa 4» → «mesa 4»; una sigla («BBQ») no se toca. */
function lowerFirst(text: string): string {
  return /^\p{Lu}\p{Ll}/u.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}
