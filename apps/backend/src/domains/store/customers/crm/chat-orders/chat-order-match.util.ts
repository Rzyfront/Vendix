import {
  normalizeSearchText,
  STOPWORDS_ES_SEARCH,
} from '../../../../../common/utils/search-text.util';

/**
 * QUI-1312 · How much a name of the store looks like what the customer wrote.
 *
 * score = 100 × (0.75 × C + 0.25 × P)
 *   C = part of the customer's words found in the store's name
 *   P = part of the store's name the customer said
 * Every word weighs its length and contributes its similarity to the closest
 * word of the other side: equal (or only plural) = 1, one starts the other =
 * 0.92, one contains the other = 0.85, misspelled = share of common letter
 * pairs (from 0.55), otherwise 0. The same words written together or in
 * another order are a 100.
 *
 * Pure and deterministic: the same text and catalog always give the same
 * number. The AI never produces or changes it.
 */
const CUSTOMER_WEIGHT = 0.75;
const NAME_WEIGHT = 0.25;
const PREFIX_SIMILARITY = 0.92;
const CONTAINED_SIMILARITY = 0.85;
const MIN_TYPO_SIMILARITY = 0.55;

/** From here on a name is worth showing. */
export const MIN_CANDIDATE_SCORE = 45;
export const SURE_SCORE = 80;
/** Lead over the second option needed to choose without asking. */
export const SURE_LEAD = 10;
export const MAX_CANDIDATES = 12;
/** Variants and add-ons are chosen alone only from this score. */
export const OPTION_SCORE = 70;

export interface ScoredCandidate<T> {
  item: T;
  score: number;
}

export type MatchStatus = 'sure' | 'doubtful' | 'not_found';

/** Words that count. All of them when the text only has filler words. */
export function matchTokens(text: unknown): string[] {
  const all = normalizeSearchText(text).split(' ').filter(Boolean);
  const meaningful = all.filter((token) => !STOPWORDS_ES_SEARCH.has(token));
  return [...new Set(meaningful.length ? meaningful : all)];
}

/** The word and its possible singulars («panes» → «pane», «pan»). */
function forms(token: string): string[] {
  if (token.length <= 3 || !token.endsWith('s')) return [token];
  const out = [token, token.slice(0, -1)];
  if (token.endsWith('es') && token.length > 4) out.push(token.slice(0, -2));
  return out;
}

function letterPairs(token: string): string[] {
  const pairs: string[] = [];
  for (let i = 0; i < token.length - 1; i += 1) pairs.push(token.slice(i, i + 2));
  return pairs;
}

function sharedPairs(a: string, b: string): number {
  const left = letterPairs(a);
  const right = letterPairs(b);
  if (!left.length || !right.length) return 0;
  const pool = [...right];
  let shared = 0;
  for (const pair of left) {
    const at = pool.indexOf(pair);
    if (at >= 0) {
      pool.splice(at, 1);
      shared += 1;
    }
  }
  return (2 * shared) / (left.length + right.length);
}

/** «5» and «5l»: same number, one side without its unit. */
function sameNumber(a: string, b: string): boolean {
  const left = /^(\d+)(\D*)$/.exec(a);
  const right = /^(\d+)(\D*)$/.exec(b);
  return !!left && !!right && left[1] === right[1] && (!left[2] || !right[2]);
}

/** 0..1 between two normalized words. */
export function wordSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const formsB = forms(b);
  if (forms(a).some((form) => formsB.includes(form))) return 1;
  // Codes and sizes («400ml», «2») never match by resemblance.
  if (/\d/.test(a) || /\d/.test(b)) return sameNumber(a, b) ? 1 : 0;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length >= 3 && long.startsWith(short)) return PREFIX_SIMILARITY;
  if (short.length >= 4 && long.includes(short)) return CONTAINED_SIMILARITY;
  if (short.length < 4) return 0;
  const typo = sharedPairs(a, b);
  return typo >= MIN_TYPO_SIMILARITY ? typo : 0;
}

function coverage(words: string[], other: string[]): number {
  let total = 0;
  let found = 0;
  for (const word of words) {
    const best = other.reduce((max, o) => Math.max(max, wordSimilarity(word, o)), 0);
    total += word.length;
    found += word.length * best;
  }
  return total ? found / total : 0;
}

/** 0..100, integer. */
export function matchScore(customerText: string, name: string): number {
  const said = matchTokens(customerText);
  const named = matchTokens(name);
  if (!said.length || !named.length) return 0;
  if (said.join('') === named.join('')) return 100;
  const value =
    CUSTOMER_WEIGHT * coverage(said, named) + NAME_WEIGHT * coverage(named, said);
  return Math.round(value * 100);
}

/** Best first; ties by shorter name, then alphabetical, then id: always the same order. */
export function rankCandidates<T extends { id: number; name: string }>(
  items: readonly T[],
  scoreOf: (item: T) => number,
  options: { min?: number; max?: number } = {},
): ScoredCandidate<T>[] {
  const min = options.min ?? MIN_CANDIDATE_SCORE;
  return items
    .map((item) => ({ item, score: scoreOf(item) }))
    .filter((candidate) => candidate.score >= min)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.item.name.length - b.item.name.length ||
        a.item.name.localeCompare(b.item.name, 'es') ||
        a.item.id - b.item.id,
    )
    .slice(0, options.max ?? MAX_CANDIDATES);
}

export function matchStatus(ranked: ReadonlyArray<{ score: number }>): MatchStatus {
  const [top, second] = ranked;
  if (!top) return 'not_found';
  if (!second) return top.score >= SURE_SCORE ? 'sure' : 'doubtful';
  if (top.score === 100 && second.score < 100) return 'sure';
  return top.score >= SURE_SCORE && top.score - second.score >= SURE_LEAD
    ? 'sure'
    : 'doubtful';
}

/** The clear winner among variants or add-ons, or null when it is not clear. */
export function clearWinner<T>(ranked: ReadonlyArray<ScoredCandidate<T>>): T | null {
  const [top, second] = ranked;
  if (!top || top.score < OPTION_SCORE) return null;
  if (second && top.score !== 100 && top.score - second.score < SURE_LEAD) return null;
  if (second && second.score === top.score) return null;
  return top.item;
}
