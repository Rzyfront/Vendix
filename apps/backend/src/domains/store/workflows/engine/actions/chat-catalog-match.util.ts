import { STOPWORDS_ES_SEARCH, normalizeSearchText } from '../../../../../common/utils/search-text.util';
import {
  MIN_CANDIDATE_SCORE,
  MatchText,
  SURE_SCORE,
  createMatcher,
  matchScore,
  matchText,
  rankCandidates,
  wordSimilarity,
} from '../../../customers/crm/chat-orders/chat-order-match.util';

/**
 * QUI-1547 · Finds what the customer of a chat asks for among ALL the active
 * products of the store, with the same matcher as «Crear orden» of the inbox
 * (accents, plurals, word order, typos, part of the name) plus everyday
 * synonyms, the variants and the category. Pure: nothing here reads the
 * database nor asks the AI.
 */

/** One product ready to compare (its texts are normalized only once). */
export interface ChatCatalogEntry {
  id: number;
  name: string;
  text: MatchText;
  /** Name of the product with each of its variants. */
  variants: MatchText[];
  categories: MatchText[];
  /** Codes of the product and its variants, normalized. */
  codes: string[];
  /** «Té Helado»: the matcher reads «te» as a filler word. */
  tea: boolean;
}

/** Words that people use for the same thing. A phrase goes with its spaces. */
const SYNONYMS: readonly (readonly string[])[] = [
  ['gaseosa', 'refresco', 'soda', 'bebida'],
  ['hamburguesa', 'burger', 'burguer', 'hamburgesa'],
  ['perro caliente', 'hot dog', 'hotdog', 'perro'],
  ['papas fritas', 'papas a la francesa', 'papas francesas', 'papitas fritas'],
  ['papas', 'papitas', 'patatas'],
  ['jugo', 'zumo'],
  ['torta', 'ponque', 'pastel', 'bizcocho'],
  ['cerveza', 'birra', 'pola'],
  ['tinto', 'cafe'],
  ['domicilio', 'envio'],
  ['camiseta', 'franela', 'playera', 'remera', 'polera'],
  ['pantalon', 'jean'],
  ['tenis', 'zapatillas', 'zapatos'],
  ['gafas', 'lentes', 'anteojos'],
  ['bolso', 'cartera'],
  ['celular', 'telefono', 'movil', 'smartphone'],
  ['computador', 'computadora', 'pc', 'portatil', 'laptop'],
  ['audifonos', 'auriculares'],
  ['televisor', 'tv', 'television'],
  ['nevera', 'refrigerador'],
  ['manicure', 'manicura'],
  ['malteada', 'batido', 'milkshake'],
  ['alitas', 'alas'],
  ['pedicure', 'pedicura'],
  ['shampoo', 'champu', 'shampu'],
  ['corte de cabello', 'corte de pelo', 'motilado', 'motilada', 'peluqueada', 'peluqueria'],
];

/** Said by some people, never the name on the menu: «pola» looks like «cola» and «pollo». */
const ONLY_SAID = ['pola', 'peluqueria'];

/** «Una gaseosa» is also any of these; who asks for one of them wants that one. */
const GASEOSAS = ['gaseosa', 'refresco', 'soda'];
const GASEOSA_BRANDS = ['coca cola', 'pepsi', 'sprite', 'postobon'];

const MAX_ALTERNATIVES = 6;
/** A synonym goes right after the word the customer wrote. */
const SYNONYM_PENALTY = 1;
/** The category names it, the product does not: after every name that does. */
const CATEGORY_SCORE = MIN_CANDIDATE_SCORE;
/** Only one of several words is in the name: the last ones. */
const ONE_WORD_SCORE = 20;
const CLEAR_WORD = 0.75;

const singular = (word: string): string => {
  if (word.length <= 3) return word;
  if (word.length > 4 && /[aeiou][rlnjd]es$/.test(word)) return word.slice(0, -2);
  return word.replace(/s$/, '');
};
const wordsKey = (text: string): string => text.split(' ').map(singular).join(' ');

/** «Uñas»: without its ñ it is the article «unas». */
const NAILS = /(?<!\p{L})uñas?(?!\p{L})/giu;
const nailsAsService = (query: string): string => query.normalize('NFC').replace(NAILS, 'manicure');

/** What the customer wrote and the same with each synonym. */
export function queryAlternatives(query: string): string[] {
  const said = normalizeSearchText(query);
  const service = nailsAsService(query);
  if (service !== query.normalize('NFC')) return [said, ...queryAlternatives(service)];
  const padded = ` ${wordsKey(said)} `;
  const out = new Set<string>([said]);
  for (const group of SYNONYMS) {
    // The longest one first: «perro caliente» before «perro».
    const found = [...group]
      .sort((a, b) => b.length - a.length)
      .find((term) => padded.includes(` ${wordsKey(term)} `));
    if (!found) continue;
    for (const other of group) {
      if (other === found || ONLY_SAID.includes(other)) continue;
      out.add(padded.replace(` ${wordsKey(found)} `, ` ${other} `).trim());
      if (out.size > MAX_ALTERNATIVES) return [...out];
    }
    if (GASEOSAS.includes(found)) {
      GASEOSA_BRANDS.forEach((brand) => out.add(padded.replace(` ${wordsKey(found)} `, ` ${brand} `).trim()));
    }
  }
  return [...out];
}

/** «Salchi papas» → «salchipapas»: two words in a row that the name may have as one. */
function joinedPairs(query: string): Array<{ word: string; text: string }> {
  const tokens = normalizeSearchText(query).split(' ').filter(Boolean);
  return tokens.slice(1).flatMap((next, i) => {
    if (![tokens[i], next].every((word) => /^\p{L}{3,}$/u.test(word))) return [];
    const word = tokens[i] + next;
    return [{ word: singular(word), text: [...tokens.slice(0, i), word, ...tokens.slice(i + 2)].join(' ') }];
  });
}

/** «Té Helado», «Te verde», «Infusión de té»: without its accent only as the first word. */
const isTea = (name: string): boolean => /^\s*t[eé]s?(?!\p{L})|(?<!\p{L})tés?(?!\p{L})/iu.test(name.normalize('NFC'));

/** «Té», «un te», «quiero un té»: nothing else was asked for. */
function onlyTea(query: string): boolean {
  const said = normalizeSearchText(query).replace(ASKING, '').split(' ');
  return said.some((word) => /^tes?$/.test(word)) && said.every((word) => /^tes?$/.test(word) || STOPWORDS_ES_SEARCH.has(word));
}

export function chatCatalogEntry(row: {
  id: number;
  name: string;
  sku?: string | null;
  variants: Array<{ name: string; sku?: string | null }>;
  categories: string[];
}): ChatCatalogEntry {
  return {
    id: row.id,
    name: row.name,
    text: matchText(row.name),
    variants: row.variants.map((v) => matchText(`${row.name} ${v.name}`)),
    categories: row.categories.map((name) => matchText(name)),
    codes: [row.sku, ...row.variants.map((v) => v.sku)]
      .map((code) => normalizeSearchText(code ?? ''))
      .filter(Boolean),
    tea: [row.name, ...row.variants.map((v) => v.name), ...row.categories].some(isTea),
  };
}

/** The name only has the first letters of a longer word the customer wrote. */
function onlyBeginnings(said: readonly MatchText[], entry: ChatCatalogEntry): boolean {
  const names = [entry.text, ...entry.variants].flatMap((name) => name.tokens);
  const alike = said.flatMap(({ tokens }) =>
    tokens.flatMap((word) => names.filter((other) => wordSimilarity(word, other) > 0).map((other) => [word, other])),
  );
  return alike.length > 0 && alike.every(([word, other]) => other.length <= 3 && word.length > other.length + 1 && word.startsWith(other));
}

const MIN_TYPO_LENGTH = 5;
/**
 * Review r20 (m3) · The same word, its root, part of a compound or a typo of
 * it. «Alas» only resembles «Talla»: that is another word.
 */
function sharesWord(word: string, other: string): boolean {
  const alike = wordSimilarity(word, other);
  if (alike >= CLEAR_WORD) return true;
  if (alike === 0) return false;
  const [short, long] = word.length <= other.length ? [word, other] : [other, word];
  if (long.startsWith(short) || singular(long).endsWith(singular(short))) return true;
  return short.length >= MIN_TYPO_LENGTH && word[0] === other[0];
}

/** How much each product looks like the query, and the order they are shown in. */
function matcherOf(query: string) {
  const said = matchText(query);
  const code = normalizeSearchText(query);
  const matchers = queryAlternatives(query).map((text, i) => ({
    score: createMatcher(text),
    said: matchText(text),
    penalty: i === 0 ? 0 : SYNONYM_PENALTY,
  }));
  const joined = joinedPairs(query).map(({ word, text }) => ({ word, score: createMatcher(text) }));
  const named = (tokens: readonly string[], name: MatchText) =>
    tokens.some((word) => name.tokens.some((other) => wordSimilarity(word, other) >= CLEAR_WORD));
  /** «Perro caliente» is not in «Bebidas calientes»: its first word, or all of one of them. */
  const sameCategory = (tokens: readonly string[], name: MatchText) => {
    const alike = (a: string, b: string) => wordSimilarity(a, b) >= CLEAR_WORD;
    return (
      tokens.length > 0 &&
      name.tokens.length > 0 &&
      (name.tokens.some((other) => alike(tokens[0], other)) || name.tokens.every((other) => tokens.some((word) => alike(word, other))))
    );
  };
  const shares = (entry: ChatCatalogEntry): boolean =>
    [entry.text, ...entry.variants].some(
      (name) => matchers.some((m) => m.said.tokens.some((word) => name.tokens.some((other) => sharesWord(word, other)))) || joined.some(({ word }) => name.tokens.some((other) => singular(other) === word)),
    );
  const tea = onlyTea(query);
  const scoreOf = (entry: ChatCatalogEntry): number => {
    if (entry.codes.includes(code)) return 100;
    if (tea) return entry.tea ? SURE_SCORE : 0;
    let best = 0;
    for (const matcher of matchers) {
      for (const name of [entry.text, ...entry.variants]) {
        best = Math.max(best, matcher.score(name) - matcher.penalty);
      }
    }
    for (const { word, score } of joined) {
      for (const name of [entry.text, ...entry.variants]) {
        if (name.tokens.some((token) => singular(token) === word)) best = Math.max(best, score(name));
      }
    }
    // «Agua con gas» only has the beginning of «gaseosa».
    const byChance = best < SURE_SCORE && onlyBeginnings(matchers.map((m) => m.said), entry);
    if (best >= MIN_CANDIDATE_SCORE && !byChance && shares(entry)) return best;
    const inCategory = entry.categories.some((name) => matchers.some((m) => sameCategory(m.said.tokens, name)));
    if (inCategory) return CATEGORY_SCORE;
    if (byChance) return ONE_WORD_SCORE;
    return matchers.some((m) => named(m.said.tokens, entry.text)) ? ONE_WORD_SCORE : 0;
  };
  /**
   * Review r16 (m2) · «Pollo apanado» → «Pollo Asado», after «Pescado Apanado»:
   * the first word says what they want, the rest how.
   */
  const wanted = [matchText(normalizeSearchText(query).replace(ASKING, '')), ...matchers.map((m) => m.said)].flatMap(({ tokens }) => tokens.slice(0, 1));
  const sameThing = (entry: ChatCatalogEntry): boolean => named(wanted, entry.text);
  const rank = (entries: readonly ChatCatalogEntry[], score: (entry: ChatCatalogEntry) => number) => {
    const ranked = rankCandidates(entries, score, {
      min: ONE_WORD_SCORE,
      max: Number.MAX_SAFE_INTEGER,
      leading: { said, textOf: (entry) => entry.text },
    });
    // Another single common word is only worth it when nothing looks like the whole.
    const good = ranked.filter((r) => r.score >= MIN_CANDIDATE_SCORE);
    return (good.length ? ranked.filter((r) => r.score >= MIN_CANDIDATE_SCORE || sameThing(r.item)) : ranked).map((r) => r.item);
  };
  return { empty: !said.tokens.length, scoreOf, rank };
}

const MAX_PARTS = 5;
/** How people ask, never the name of a product. */
const ASKING =
  /^(?:(?:hola|quiero|quisiera|deseo|dame|deme|me das|me regalas|regalame|enviame|para pedir|por favor|un|una|unos|unas|dos|tres|cuatro|cinco|seis|\d{1,2}|de)\s+)+(?=\S)/;

/** «Dos hamburguesas y una coca cola»: each product by itself. */
export function queryParts(query: string): string[] {
  const parts = nailsAsService(query)
    .split(/[,;+\n]|\s+(?:y|e|m[aá]s)\s+/i)
    .map((part) => normalizeSearchText(part).trim().replace(ASKING, ''))
    .filter((part) => /\p{L}{3}|^tes?$/u.test(part));
  const unique = [...new Set(parts)].slice(0, MAX_PARTS);
  return unique.length > 1 ? unique : [];
}

/** One of each in turns, so the first results have something of every product. */
function inTurns(lists: readonly ChatCatalogEntry[][]): ChatCatalogEntry[] {
  const out = new Set<ChatCatalogEntry>();
  const longest = Math.max(0, ...lists.map((list) => list.length));
  for (let i = 0; i < longest; i += 1) lists.forEach((list) => list[i] && out.add(list[i]));
  return [...out];
}

/** One product has the whole name («Pan y queso»): the query is not split. */
const hasWhole = (query: string, [first]: readonly ChatCatalogEntry[]): boolean =>
  !!first && matchScore(query, first.name) >= SURE_SCORE;

/** «Hamburguesa con papas» → «papas», unless the best product already has it («Café con Leche»). */
const sidesOf = (part: string, [best]: readonly ChatCatalogEntry[]): string[] =>
  normalizeSearchText(part)
    .split(/\s+con\s+/)
    .slice(1)
    .map((side) => side.trim().replace(ASKING, ''))
    .filter((side) => /\p{L}{3}/u.test(side) && !best?.text.tokens.some((name) => wordSimilarity(matchText(side).tokens[0] ?? '', name) >= CLEAR_WORD))
    .slice(0, MAX_PARTS);

/** «Papas» → «Papas a la Francesa», never «leche» → «Café con Leche»: it is sold by itself. */
const soldAlone = (side: string, [first]: readonly ChatCatalogEntry[]): boolean => {
  const [wanted] = matchText(side).tokens;
  const [name] = first?.text.tokens ?? [];
  return !!wanted && !!name && wordSimilarity(wanted, name) >= CLEAR_WORD;
};

/** The pieces of the query to look up, and how to put together what each one found. */
function* lookUps(query: string): Generator<string, ChatCatalogEntry[], ChatCatalogEntry[]> {
  const whole = yield query;
  const parts = queryParts(query);
  if (hasWhole(query, whole) && !parts.some(onlyTea) && !sidesOf(query, whole).length) return whole;
  const lists: ChatCatalogEntry[][] = [];
  for (const part of parts.length ? parts : [query]) {
    const found = parts.length ? yield part : whole;
    lists.push(found);
    // Review r18 (n1) · «Hamburguesa doble con papas»: no product has both.
    for (const side of sidesOf(part, found)) {
      const beside = yield side;
      if (soldAlone(side, beside)) lists.push(beside);
    }
  }
  return lists.length > 1 ? inTurns(lists) : lists[0];
}

const MENU =
  /^(?:(?:ver|muestrame|muestras|envias|mandas|pasas|mostrar|enviame|mandame|pasame|regalame|dame|quiero|quisiera|me|puedes|podrias|por favor|cual|es|tienes|tienen|hay) )*(?:(?:el|la|los|las|su|tu|un|una) )*(?:menu|carta|catalogo|comidas?)(?: (?:completo|completa|de hoy|hoy|por favor))*$/;
const WHAT_THEY_SELL =
  /^(?:(?:hola|buenas|buenos dias|buenas tardes|buenas noches|y) )*que (?:mas )?(?:tienes|tienen|hay|vendes|venden|ofreces|ofrecen|manejas|manejan)(?: (?:hoy|ahora|disponible|(?:de|para|en) (?:el )?(?:comer|comida|almorzar|almuerzo|cenar|cena|desayunar|desayuno|tomar|beber|menu|carta|catalogo|venta)))*$/;
const TO_DRINK = /\b(?:tomar|beber)\b/;
const TO_EAT = /\b(?:comer|comidas?|almorzar|almuerzo|cenar|cena|desayunar|desayuno)\b/;
const DRINKS = /\b(?:bebidas?|gaseosas?|refrescos?|jugos?|cervezas?|licores|vinos?)\b/;

/**
 * Review r24 (n1) · «Menú», «¿qué tienes de comer?»: they name no product, they
 * ask for what the store sells. What has that name («Menú del día») goes first.
 */
function withTheMenu(query: string, found: ChatCatalogEntry[], entries: readonly ChatCatalogEntry[]): ChatCatalogEntry[] {
  const said = normalizeSearchText(query).replace(/[^\p{L}\d ]/gu, ' ').replace(/ +/g, ' ').trim();
  if (!MENU.test(said) && !WHAT_THEY_SELL.test(said)) return found;
  const isDrink = (entry: ChatCatalogEntry): boolean => entry.categories.some(({ tokens }) => DRINKS.test(tokens.join(' ')));
  const wanted = TO_DRINK.test(said) ? entries.filter(isDrink) : TO_EAT.test(said) ? entries.filter((entry) => !isDrink(entry)) : entries;
  const first = WHAT_THEY_SELL.test(said) ? [] : found;
  return [...new Set([...first, ...(wanted.length ? wanted : entries)])];
}

/** Every product that matches, best first. */
export function matchChatCatalog(query: string, entries: readonly ChatCatalogEntry[]): ChatCatalogEntry[] {
  const steps = lookUps(query);
  let step = steps.next();
  while (!step.done) step = steps.next(matchOne(step.value, entries));
  return withTheMenu(query, step.value, entries);
}

function matchOne(query: string, entries: readonly ChatCatalogEntry[]): ChatCatalogEntry[] {
  const { empty, scoreOf, rank } = matcherOf(query);
  return empty ? [] : rank(entries, scoreOf);
}

const COMPARED_AT_ONCE = 250;

/** The same, letting the other requests of the server run while it compares. */
export async function matchBigChatCatalog(
  query: string,
  entries: readonly ChatCatalogEntry[],
): Promise<ChatCatalogEntry[]> {
  const steps = lookUps(query);
  let step = steps.next();
  while (!step.done) step = steps.next(await matchBigOne(step.value, entries));
  return withTheMenu(query, step.value, entries);
}

async function matchBigOne(query: string, entries: readonly ChatCatalogEntry[]): Promise<ChatCatalogEntry[]> {
  const { empty, scoreOf, rank } = matcherOf(query);
  if (empty) return [];
  const scores = new Map<ChatCatalogEntry, number>();
  for (let from = 0; from < entries.length; from += COMPARED_AT_ONCE) {
    if (from > 0) await new Promise<void>((resolve) => setImmediate(resolve));
    for (const entry of entries.slice(from, from + COMPARED_AT_ONCE)) {
      const score = scoreOf(entry);
      if (score >= ONE_WORD_SCORE) scores.set(entry, score);
    }
  }
  return rank([...scores.keys()], (entry) => scores.get(entry) ?? 0);
}
