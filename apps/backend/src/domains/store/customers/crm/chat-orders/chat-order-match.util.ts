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
 * word of the other side: equal (or only plural) = 1, misspelled = share of
 * common letter pairs (from 0.55), one starts the other = 0.6, one contains the
 * other = 0.55, otherwise 0. The same words written together or in another
 * order are a 100.
 *
 * «agua» is not «Aguacate»: a name that only resembles one of the customer's
 * words stays below any name that has them all (75 or more) and is never sure.
 *
 * Pure and deterministic: the same text and catalog always give the same
 * number. The AI never produces or changes it.
 */
const CUSTOMER_WEIGHT = 0.75;
const NAME_WEIGHT = 0.25;
const PREFIX_SIMILARITY = 0.6;
const CONTAINED_SIMILARITY = 0.55;
const MIN_TYPO_SIMILARITY = 0.55;
/** Below this a word only resembles the other one. */
const CLEAR_WORD_SIMILARITY = 0.75;
/** Under the 75 of a name with every word of the customer. */
const MAX_WEAK_SCORE = 74;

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

/** A text ready to compare: each name of the catalog is normalized only once. */
export interface MatchText {
  tokens: string[];
  joined: string;
}

export function matchText(text: unknown): MatchText {
  const tokens = matchTokens(text);
  return { tokens, joined: tokens.join('') };
}

/**
 * 0..100, integer: how much each name looks like what the customer wrote.
 * Words repeat a lot in a catalog, so every pair is compared only once.
 */
export function createMatcher(customerText: string): (name: MatchText) => number {
  const said = matchText(customerText);
  const known = new Map<string, number[]>();
  const similarities = (word: string): number[] => {
    let values = known.get(word);
    if (!values) known.set(word, (values = said.tokens.map((own) => wordSimilarity(own, word))));
    return values;
  };
  return (name) => {
    if (!said.tokens.length || !name.tokens.length) return 0;
    if (said.joined === name.joined) return 100;
    const best = said.tokens.map(() => 0);
    let named = 0;
    let namedLength = 0;
    for (const word of name.tokens) {
      let top = 0;
      similarities(word).forEach((value, index) => {
        if (value > best[index]) best[index] = value;
        if (value > top) top = value;
      });
      named += word.length * top;
      namedLength += word.length;
    }
    let found = 0;
    let saidLength = 0;
    said.tokens.forEach((word, index) => {
      found += word.length * best[index];
      saidLength += word.length;
    });
    const score = Math.round(
      100 * (CUSTOMER_WEIGHT * (found / saidLength) + NAME_WEIGHT * (named / namedLength)),
    );
    const weak = best.some((value) => value > 0 && value < CLEAR_WORD_SIMILARITY);
    return weak ? Math.min(score, MAX_WEAK_SCORE) : score;
  };
}

/** 0..100, integer. */
export function matchScore(customerText: string, name: string): number {
  return createMatcher(customerText)(matchText(name));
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
