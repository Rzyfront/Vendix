import { normalizeText } from '../../../../../../shared/utils/highlight-parts';
import { type FloorTone, searchOccupiedCards } from './occupied-tables.util';

/**
 * QUI-1390 — buscar una mesa en el plano. Mismas palabras que «Ocupadas»
 * (`searchOccupiedCards`), con el número exacto siempre de primero.
 */
export interface FloorSearchItem {
  id: number;
  name: string;
  tone: FloorTone;
  status: string;
  /** Cliente o alias de la cuenta, o quien reservó. */
  customer: string | null;
  waiter: string | null;
  /** Lo que debe; `null` si no tiene cuenta o el usuario no puede ver montos. */
  due: string | null;
  haystack: string;
}

export interface FloorSearchResult {
  hits: FloorSearchItem[];
  /** La mesa a la que el mapa va solo; `null` si hay que elegir. */
  match: FloorSearchItem | null;
}

const collator = new Intl.Collator('es', { numeric: true, sensitivity: 'base' });

/** «Mesa-2», «Mesa #2» y «Mesa2» se leen igual. Mismo criterio de `table-order.util` del servidor, más el «#». */
function nameKey(name: string): string {
  return normalizeText(name)
    .replace(/[\s\-_./#]+/g, ' ')
    .replace(/(\p{L})(?=\d)/gu, '$1 ')
    .trim();
}

/** Por número: Mesa 2 < Mesa 10, A2 < A10. */
function compareTableNames(a: FloorSearchItem, b: FloorSearchItem): number {
  return collator.compare(nameKey(a.name), nameKey(b.name)) || a.id - b.id;
}

/**
 * El número de la mesa: «12» es el de «Mesa 12», no el de «112» ni «12B». Un
 * nombre con dos números («Mesa 1-2») no es exacto por ninguno.
 */
function numberOf(key: string): number | null {
  const numbers = key.split(' ').filter((word) => /^\d+$/.test(word));
  return numbers.length === 1 ? Number(numbers[0]) : null;
}

/** Alguna palabra del nombre empieza por lo escrito: «1» en «Mesa 10». */
function startsWord(key: string, termKey: string): boolean {
  return ` ${key}`.includes(` ${termKey}`);
}

/** 0: es esa mesa; 1: una palabra del nombre empieza así; 2: está en el nombre; 3: en otro dato. */
function rankOf(key: string, termKey: string): number {
  if (key === termKey || (/^\d+$/.test(termKey) && numberOf(key) === Number(termKey))) return 0;
  if (startsWord(key, termKey)) return 1;
  return key.includes(termKey) ? 2 : 3;
}

/** Mesas que coinciden, de la más parecida a la menos, y por número. */
export function searchFloorTables(items: readonly FloorSearchItem[], term: string): FloorSearchResult {
  const termKey = nameKey(term);
  if (!termKey) return { hits: [], match: null };
  const byWords = new Set(searchOccupiedCards(items, term.replace(/#/g, ' ')));
  // «Terraza 5» es la mesa 5 de la terraza, salvo que alguna mesa ya diga eso
  // tal cual («Piso 2» también puede ser la zona).
  const literal = items.some((item) => startsWord(nameKey(item.haystack), termKey));
  const number = literal ? null : numberOf(termKey);
  const ranked = items
    .map((item) => ({ item, key: nameKey(item.name) }))
    .filter(({ item, key }) => byWords.has(item) || startsWord(key, termKey))
    .map(({ item, key }) => ({
      item,
      rank: number !== null && byWords.has(item) && numberOf(key) === number ? 0 : rankOf(key, termKey),
    }))
    .sort((a, b) => a.rank - b.rank || compareTableNames(a.item, b.item));
  const hits = ranked.map(({ item }) => item);
  // Dos mesas con el mismo número (una por zona): elige la persona.
  const exact = ranked.filter(({ rank }) => rank === 0);
  const match = hits.length === 1 ? hits[0] : exact.length === 1 ? exact[0].item : null;
  return { hits, match };
}

/** La persona del resultado: el mesero solo si se buscó por él. */
export function searchPersonOf(item: FloorSearchItem, term: string): string | null {
  // La lista dice «mesero Ana»: también se puede escribir así.
  if (item.waiter && /^\s*mesero(\s|$)/i.test(term)) return `mesero ${item.waiter}`;
  const byName = (name: string | null): boolean =>
    !!name && searchOccupiedCards([{ haystack: normalizeText(name) }], term).length > 0;
  return byName(item.waiter) && !byName(item.customer) ? `mesero ${item.waiter}` : item.customer;
}
