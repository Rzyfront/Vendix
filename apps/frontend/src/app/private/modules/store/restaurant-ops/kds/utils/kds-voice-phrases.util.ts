import type { KitchenTicket, KitchenTicketItem, KitchenTicketStatus } from '../interfaces';
import { KDS_DELIVERABLE_DEFAULTS, type KdsDeliverableTypes } from './kds-deliverable-types';
import { deliveryTurnedOff, ticketDeliverer } from './kds-item-progress.util';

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
const MAX_NAME_LENGTH = 36;
const MAX_VARIANT_LENGTH = 24;

const NUMBER_WORDS = [
  'cero', 'uno', 'dos', 'tres', 'cuatro', 'cinco', 'seis', 'siete', 'ocho',
  'nueve', 'diez', 'once', 'doce', 'trece', 'catorce', 'quince', 'dieciséis',
  'diecisiete', 'dieciocho', 'diecinueve', 'veinte',
];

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

/** Sustantivos femeninos comunes de cocina que no terminan en -a. */
const FEMININE_NOUNS = new Set([
  'carne', 'leche', 'sal', 'miel', 'col', 'nuez', 'res', 'orden', 'porción', 'ración',
]);

/** Sustantivos masculinos terminados en -a (evita «una día»). */
const MASCULINE_A_NOUNS = new Set([
  'día', 'dia', 'aroma', 'clima', 'mapa', 'tema', 'sistema', 'sofá', 'sofa',
]);

/** Sustantivos femeninos con «a» tónica inicial: «un/el agua», «dos/las aguas». */
const STRESSED_A_FEMININE = new Set(['agua', 'águila', 'aguila']);

/** Palabras terminadas en -s que son singulares (no se tratan como plural). */
const SINGULAR_S_NOUNS = new Set([
  'res', 'mes', 'gas', 'anís', 'anis', 'país', 'pais', 'maís', 'hummus', 'humus',
  'cuscús', 'cuscus', 'citrus', 'express', 'tres', 'seis', 'dos',
]);

/** Sustantivos españoles en consonante con plural seguro en -es. */
const ES_PLURAL_NOUNS = new Set([
  'pan', 'flan', 'tamal', 'pastel', 'cóctel', 'coctel', 'bistec', 'atún', 'atun', 'salmón', 'salmon',
]);

/** Lugares del salón que llevan artículo masculino. */
const MASCULINE_PLACES = new Set(['salón', 'salon', 'patio', 'bar', 'jardín', 'jardin', 'balcón', 'balcon', 'comedor', 'piso', 'nivel', 'box', 'vip']);

type DishArticle = 'indefinite' | 'definite';

interface StructuredOwner {
  kind: 'place' | 'customer' | 'number' | 'none';
  /** Etiqueta base limpia: `mesa 4`, `estación Billar 2`, `Andrea`, `4` o `''`. */
  label: string;
  /** Con artículo para lugares (`la mesa 4`, `el patio 1`, `la estación Billar 2`). */
  withArticle: string;
  /** Contracción tras «de» (`de la mesa 4`, `del patio 1`, `de Andrea`, `del pedido 4`). */
  ofPhrase: string;
  /** Contracción tras «para» (`para la mesa 4`, `para Andrea`, `número 4`). */
  forPhrase: string;
  /** Contracción tras «en» / «a» en «Para entregar». */
  deliverPhrase: string;
}

/**
 * QUI-1299 — frase natural y completa para cada momento del tablero: qué pasó,
 * qué plato es (con su variante si la tiene) y para quién. Formato fijo sin IA,
 * idéntico en voz Vendix y en voz del equipo.
 */
export function ticketPhrase(
  kind: Exclude<KdsVoiceKind, 'expired'>,
  ticket: KitchenTicket,
  types: KdsDeliverableTypes = KDS_DELIVERABLE_DEFAULTS,
): string {
  const phrase = momentPhrase(kind, ticket);
  // QUI-1505 — dice quién entrega solo si la tienda apagó este pedido: con los
  // valores de siempre la voz no cambia.
  const saysWho = kind === 'ready' || (kind === 'new' && hasDeliveryLines(ticket));
  if (!saysWho || !deliveryTurnedOff(ticket, types)) return phrase;
  const who =
    ticketDeliverer(ticket) === 'mesero' ? '. Lo entrega el mesero' : '. Lo entrega la caja';
  return truncatePhrase(phrase, KDS_PHRASE_MAX_LENGTH - who.length) + who;
}

function momentPhrase(kind: Exclude<KdsVoiceKind, 'expired'>, ticket: KitchenTicket): string {
  const owner = resolveOwner(ticket);

  // QUI-1278 — un ticket nuevo con líneas «Por entregar» (bebidas/físicos).
  if (kind === 'new' && hasDeliveryLines(ticket)) {
    const toDeliver = dishList(ticket, 'indefinite', { deliveryOnly: true });
    const toPrepare = dishList(ticket, 'indefinite', { deliveryOnly: false });
    if (toPrepare && toDeliver) {
      const head = formatNewHead(owner, toPrepare);
      return truncatePhrase(`${head}. Para entregar: ${toDeliver}`);
    }
    if (toDeliver) {
      return truncatePhrase(`${owner.deliverPhrase}: ${toDeliver}`);
    }
    return truncatePhrase(owner.deliverPhrase);
  }

  switch (kind) {
    case 'new': {
      const dishes = dishList(ticket, 'indefinite');
      return truncatePhrase(formatNewHead(owner, dishes));
    }

    case 'preparing': {
      const dishes = dishList(ticket, 'definite');
      if (!dishes) return truncatePhrase(`En preparación ${orderSubject(owner)}`);
      if (owner.kind === 'none') return truncatePhrase(`En preparación, ${dishes}`);
      return truncatePhrase(`En preparación, ${dishes} ${owner.ofPhrase}`);
    }

    case 'ready': {
      const dishes = dishList(ticket, owner.kind === 'number' || owner.kind === 'none' ? 'indefinite' : 'definite');
      if (owner.kind === 'number') {
        return truncatePhrase(dishes ? `Pedido ${owner.label} listo: ${dishes}` : `Pedido ${owner.label} listo`);
      }
      if (owner.kind === 'none') {
        return truncatePhrase(dishes ? `Pedido listo: ${dishes}` : 'Pedido listo');
      }
      if (!dishes) return truncatePhrase(`Pedido listo ${owner.forPhrase}`);
      return truncatePhrase(`Pedido listo: ${dishes} ${owner.ofPhrase}`);
    }

    case 'delivered':
      return truncatePhrase(`Entregado ${orderSubject(owner)}`);

    case 'delayed': {
      const dishes = dishList(ticket, 'indefinite');
      const head = `Está demorado ${orderSubject(owner)}`;
      return truncatePhrase(dishes ? `${head}: ${dishes}` : head);
    }

    case 'cancelled': {
      const dishes = dishList(ticket, 'indefinite', { includeCancelled: true });
      const head = `Se canceló ${orderSubject(owner)}`;
      return truncatePhrase(dishes ? `${head}: ${dishes}` : head);
    }

    case 'reverted': {
      const target = REVERTED_TO[ticket.status] ?? 'un paso anterior';
      const subject = orderSubject(owner);
      const capitalized = subject.charAt(0).toUpperCase() + subject.slice(1);
      return truncatePhrase(`${capitalized} volvió a ${target}`);
    }
  }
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

/** «Quedaron tres pedidos vencidos»: todos los del cierre en una sola frase. */
export function expiredPhrase(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return 'Quedaron pedidos vencidos';
  const safe = Math.floor(count);
  if (safe === 1) return 'Quedó un pedido vencido';
  return `Quedaron ${countWord(safe, false)} pedidos vencidos`;
}

/**
 * De quién es (texto corto): mesa o estación de servicio; si no, primer nombre
 * o apodo del cliente; si tampoco, el número diario del pedido (nunca el id
 * interno de la base de datos).
 */
export function ticketOwner(ticket: KitchenTicket): string {
  const owner = resolveOwner(ticket);
  if (owner.kind === 'number') return `pedido ${owner.label}`;
  if (owner.kind === 'none') return 'el pedido';
  return owner.label;
}

function formatNewHead(owner: StructuredOwner, dishes: string): string {
  const base =
    owner.kind === 'number'
      ? `Nuevo pedido número ${owner.label}`
      : owner.kind === 'none'
        ? 'Nuevo pedido'
        : `Nuevo pedido ${owner.forPhrase}`;
  return dishes ? `${base}: ${dishes}` : base;
}

function orderSubject(owner: StructuredOwner): string {
  if (owner.kind === 'number') return `el pedido ${owner.label}`;
  if (owner.kind === 'none') return 'el pedido';
  return `el pedido ${owner.ofPhrase}`;
}

function resolveOwner(ticket: KitchenTicket): StructuredOwner {
  const table = cleanName(ticket.table?.name);
  if (table) {
    const label = /^\d+$/.test(table) ? `mesa ${table}` : lowerFirst(table);
    return buildPlaceOwner(label);
  }

  const station = cleanName(ticket.order?.service_session?.station?.name);
  if (station) {
    const label = /^estación/i.test(station) ? lowerFirst(station) : `estación ${station}`;
    return buildPlaceOwner(label);
  }

  const customer =
    shortCustomerName(ticket.order?.customer_alias) ||
    shortCustomerName(ticket.order?.users?.first_name);
  if (customer) {
    return {
      kind: 'customer',
      label: customer,
      withArticle: customer,
      ofPhrase: `de ${customer}`,
      forPhrase: `para ${customer}`,
      deliverPhrase: `Para entregar a ${customer}`,
    };
  }

  // Solo el consecutivo diario visible al cocinero, nunca el ID interno `ticket.id`.
  const daily = ticket.daily_number;
  if (typeof daily === 'number' && Number.isFinite(daily) && daily > 0) {
    const num = String(Math.floor(daily));
    return {
      kind: 'number',
      label: num,
      withArticle: `el pedido ${num}`,
      ofPhrase: `del pedido ${num}`,
      forPhrase: `número ${num}`,
      deliverPhrase: `Para entregar, pedido ${num}`,
    };
  }

  return {
    kind: 'none',
    label: '',
    withArticle: 'el pedido',
    ofPhrase: 'del pedido',
    forPhrase: '',
    deliverPhrase: 'Para entregar',
  };
}

function buildPlaceOwner(label: string): StructuredOwner {
  const hasArticle = /^(el|la|los|las)\s+/i.test(label);
  let withArticle: string;
  if (hasArticle) {
    withArticle = label;
  } else {
    const first = label.split(' ')[0].toLowerCase();
    const article = MASCULINE_PLACES.has(first) ? 'el' : 'la';
    withArticle = `${article} ${label}`;
  }
  const ofPhrase = /^el\s+/i.test(withArticle)
    ? `del ${withArticle.slice(3)}`
    : `de ${withArticle}`;
  return {
    kind: 'place',
    label,
    withArticle,
    ofPhrase,
    forPhrase: `para ${withArticle}`,
    deliverPhrase: `Para entregar en ${withArticle}`,
  };
}

/** Hasta tres platos (con su variante) y su cantidad; si hay más, termina con «y dos más». */
function dishList(
  ticket: KitchenTicket,
  article: DishArticle,
  options: { deliveryOnly?: boolean; includeCancelled?: boolean } = {},
): string {
  const rawItems = ticket.items ?? [];
  const activeItems = rawItems.filter((i) => i.status !== 'cancelled');
  // Al cancelar un ticket, sus líneas suelen venir ya canceladas: se leen igual.
  const sourceItems =
    options.includeCancelled && activeItems.length === 0 ? rawItems : activeItems;

  // El mismo plato con la misma variante en dos líneas (ej. una con nota) se suma;
  // dos variantes distintas del mismo plato quedan separadas.
  const quantities = new Map<string, number>();
  for (const item of sourceItems) {
    if (
      options.deliveryOnly !== undefined &&
      (item.is_delivery_only === true) !== options.deliveryOnly
    ) {
      continue;
    }
    const label = dishLabel(item);
    if (!label) continue;
    const qty = Number(item.quantity);
    const safeQty = Number.isFinite(qty) && qty > 0 ? qty : 1;
    quantities.set(label, (quantities.get(label) ?? 0) + safeQty);
  }

  const dishes = [...quantities];
  const spoken = dishes
    .slice(0, MAX_DISHES)
    .map(([name, quantity]) => dishWithQuantity(name, quantity, article));
  const rest = dishes.length - spoken.length;
  if (rest > 0) {
    return `${spoken.join(', ')} y ${rest === 1 ? 'uno' : countWord(rest, false)} más`;
  }
  const last = spoken.pop();
  if (!last) return '';
  return spoken.length ? `${spoken.join(', ')} y ${last}` : last;
}

/** Nombre del plato + variante (si la trae y no está repetida en el nombre). */
function dishLabel(item: KitchenTicketItem): string {
  const product = cleanName(item.product?.name, MAX_NAME_LENGTH);
  if (!product) return '';
  const variant = cleanName(item.variant_label, MAX_VARIANT_LENGTH);
  if (!variant) return product;
  if (product.toLowerCase().endsWith(variant.toLowerCase())) return product;
  return `${product} ${lowerFirst(variant)}`;
}

function dishWithQuantity(name: string, quantity: number, article: DishArticle): string {
  const [first, ...others] = lowerFirst(name).split(' ');
  const firstLower = first.toLowerCase();

  // «Agua»: femenino plural («dos aguas», «las aguas»), artículo «un/el» en singular.
  if (STRESSED_A_FEMININE.has(firstLower)) {
    if (quantity === 1) {
      const art = article === 'definite' ? 'el' : 'un';
      return [art, first, ...others].join(' ');
    }
    const noun = `${first}s`;
    const num = countWord(quantity, true);
    return article === 'definite'
      ? ['las', num, noun, ...others].join(' ')
      : [num, noun, ...others].join(' ');
  }

  // Platos cuyo nombre ya está en plural («Tacos al pastor», «Papas fritas», «Alitas»).
  if (isAlreadyPlural(firstLower)) {
    const feminine = isFemininePlural(firstLower, others[0]);
    if (quantity === 1) {
      const art =
        article === 'definite'
          ? feminine ? 'las' : 'los'
          : feminine ? 'unas' : 'unos';
      return [art, first, ...others].join(' ');
    }
    const num = countWord(quantity, feminine);
    return article === 'definite'
      ? [feminine ? 'las' : 'los', num, first, ...others].join(' ')
      : [num, first, ...others].join(' ');
  }

  const feminine = isFeminineSingular(firstLower, others[0]);
  if (quantity === 1) {
    const art =
      article === 'definite'
        ? feminine ? 'la' : 'el'
        : feminine ? 'una' : 'un';
    return [art, first, ...others].join(' ');
  }

  const noun = pluralize(first);
  const num = countWord(quantity, feminine);
  return article === 'definite'
    ? [feminine ? 'las' : 'los', num, noun, ...others].join(' ')
    : [num, noun, ...others].join(' ');
}

function isAlreadyPlural(word: string): boolean {
  if (word.length < 4 || SINGULAR_S_NOUNS.has(word)) return false;
  return /(as|os|ones|ces|tes|les|nes|res|ts|gs|ps|ks)$/i.test(word);
}

function isFemininePlural(first: string, second?: string): boolean {
  if (/(as|iones)$/i.test(first)) return true;
  if (/^(nueces|carnes|leches|flores|costillas|alitas|papas|empanadas)$/i.test(first)) return true;
  if (second && /(as|adas|idas)$/i.test(second)) return true;
  return false;
}

function isFeminineSingular(first: string, second?: string): boolean {
  if (MASCULINE_A_NOUNS.has(first)) return false;
  if (FEMININE_NOUNS.has(first)) return true;
  if (/(a|ción|sión|dad|tad|tud)$/i.test(first)) return true;
  if (second && /^\p{L}+(ada|ida|osa|ina|era)$/iu.test(second)) return true;
  return false;
}

/** Solo los plurales seguros; una palabra de otro idioma se deja como está. */
function pluralize(word: string): string {
  const lower = word.toLowerCase();
  if (ES_PLURAL_NOUNS.has(lower)) {
    if (/ún$/i.test(word)) return word.replace(/ún$/i, 'unes');
    if (/ón$/i.test(word)) return word.replace(/ón$/i, 'ones');
    return `${word}es`;
  }
  if (/[aeiouáéó]$/i.test(word)) return `${word}s`;
  if (/ón$/i.test(word)) return word.replace(/ón$/i, 'ones');
  if (/án$/i.test(word)) return word.replace(/án$/i, 'anes');
  if (/ín$/i.test(word)) return word.replace(/ín$/i, 'ines');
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
function cleanName(raw: string | null | undefined, maxLen = MAX_NAME_LENGTH): string {
  let name = (raw ?? '').replace(/[*_#`~<>|[\]{}]/g, ' ').replace(/\s+/g, ' ').trim();
  if (name.length > 4 && name === name.toUpperCase()) name = name.toLowerCase();
  if (name.length <= maxLen) return name;
  const cut = name.slice(0, maxLen + 1);
  const space = cut.lastIndexOf(' ');
  return cut.slice(0, space > 0 ? space : maxLen);
}

/** Recorta sin partir una palabra ni dejar puntuación colgando. */
function truncatePhrase(text: string, max = KDS_PHRASE_MAX_LENGTH): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (normalized.length <= max) return normalized;
  const cut = normalized.slice(0, max + 1);
  const space = cut.lastIndexOf(' ');
  const trimmed = cut.slice(0, space > 0 ? space : max);
  return trimmed.replace(/[,:;.\s]+$/, '');
}

/** «Mesa 4» → «mesa 4»; una sigla («BBQ», «XL») no se toca. */
function lowerFirst(text: string): string {
  return /^\p{Lu}\p{Ll}/u.test(text) ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}
