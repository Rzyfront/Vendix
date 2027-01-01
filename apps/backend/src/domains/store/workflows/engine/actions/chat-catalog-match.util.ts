import { normalizeSearchText } from '../../../../../common/utils/search-text.util';
import {
  MIN_CANDIDATE_SCORE,
  MatchText,
  createMatcher,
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
}

/** Words that people use for the same thing. A phrase goes with its spaces. */
const SYNONYMS: readonly (readonly string[])[] = [
  ['gaseosa', 'refresco', 'soda', 'bebida'],
  ['hamburguesa', 'burger', 'hamburgesa'],
  ['perro caliente', 'hot dog', 'hotdog', 'perro'],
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
  ['pedicure', 'pedicura'],
];

const MAX_ALTERNATIVES = 6;
/** A synonym goes right after the word the customer wrote. */
const SYNONYM_PENALTY = 1;
/** The category names it, the product does not: after every name that does. */
const CATEGORY_SCORE = MIN_CANDIDATE_SCORE;
/** Only one of several words is in the name: the last ones. */
const ONE_WORD_SCORE = 20;
const CLEAR_WORD = 0.75;

const singular = (word: string): string => (word.length > 3 ? word.replace(/s$/, '') : word);
const wordsKey = (text: string): string => text.split(' ').map(singular).join(' ');

/** What the customer wrote and the same with each synonym. */
export function queryAlternatives(query: string): string[] {
  const said = normalizeSearchText(query);
  const padded = ` ${wordsKey(said)} `;
  const out = new Set<string>([said]);
  for (const group of SYNONYMS) {
    // The longest one first: «perro caliente» before «perro».
    const found = [...group]
      .sort((a, b) => b.length - a.length)
      .find((term) => padded.includes(` ${wordsKey(term)} `));
    if (!found) continue;
    for (const other of group) {
      if (other === found) continue;
      out.add(padded.replace(` ${wordsKey(found)} `, ` ${other} `).trim());
      if (out.size > MAX_ALTERNATIVES) return [...out];
    }
  }
  return [...out];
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
  };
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
  const named = (tokens: readonly string[], name: MatchText) =>
    tokens.some((word) => name.tokens.some((other) => wordSimilarity(word, other) >= CLEAR_WORD));
  const scoreOf = (entry: ChatCatalogEntry): number => {
    if (entry.codes.includes(code)) return 100;
    let best = 0;
    for (const matcher of matchers) {
      for (const name of [entry.text, ...entry.variants]) {
        best = Math.max(best, matcher.score(name) - matcher.penalty);
      }
    }
    if (best >= MIN_CANDIDATE_SCORE) return best;
    const inCategory = entry.categories.some((name) => matchers.some((m) => named(m.said.tokens, name)));
    if (inCategory) return CATEGORY_SCORE;
    return matchers.some((m) => named(m.said.tokens, entry.text)) ? ONE_WORD_SCORE : 0;
  };
  const rank = (entries: readonly ChatCatalogEntry[], score: (entry: ChatCatalogEntry) => number) => {
    const ranked = rankCandidates(entries, score, {
      min: ONE_WORD_SCORE,
      max: Number.MAX_SAFE_INTEGER,
      leading: { said, textOf: (entry) => entry.text },
    });
    // A single common word is only worth it when nothing looks like the whole.
    const good = ranked.filter((r) => r.score >= MIN_CANDIDATE_SCORE);
    return (good.length ? good : ranked).map((r) => r.item);
  };
  return { empty: !said.tokens.length, scoreOf, rank };
}

/** Every product that matches, best first. */
export function matchChatCatalog(query: string, entries: readonly ChatCatalogEntry[]): ChatCatalogEntry[] {
  const { empty, scoreOf, rank } = matcherOf(query);
  return empty ? [] : rank(entries, scoreOf);
}

const COMPARED_AT_ONCE = 250;

/** The same, letting the other requests of the server run while it compares. */
export async function matchBigChatCatalog(
  query: string,
  entries: readonly ChatCatalogEntry[],
): Promise<ChatCatalogEntry[]> {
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
