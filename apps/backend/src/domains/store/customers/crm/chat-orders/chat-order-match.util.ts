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
 * order are a 100, and «cocacola» finds the «Coca-Cola» of «Coca-Cola 400 ml».
 *
 * «agua» is not «Aguacate»: a name that only resembles one of the customer's
 * words stays below any name that has them all (75 or more) and is never sure.
 *
 * «sin gas» is not «con gas»: a name that says the opposite of the customer
 * stays under the score the screen chooses alone (65), and one that does not
 * say the «sin» of the customer is never sure.
 *
 * «hamburguesa» is first «Hamburguesa Clásica» and then «Pan para
 * hamburguesa»: a product that begins with what the customer said goes before
 * the ones that only mention it (see `rankCandidates`).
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
/** «con gas» for «sin gas»: shown as an option, never chosen. */
const MAX_OPPOSITE_SCORE = 60;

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
  /** Words said with «sin» before them («sin gas ni azúcar»). */
  without: string[];
}

export function matchText(text: unknown): MatchText {
  const tokens = matchTokens(text);
  return { tokens, joined: tokens.join(''), without: wordsWithout(text, tokens) };
}

function wordsWithout(text: unknown, tokens: string[]): string[] {
  const without = new Set<string>();
  // Most names of a catalog do not have it: not normalized twice.
  if (!/\bsin\b/i.test(String(text ?? ''))) return [];
  let negated = false;
  let last = false;
  for (const word of normalizeSearchText(text).split(' ')) {
    if (word === 'sin') negated = true;
    else if (word === 'con') negated = false;
    else if (word === 'ni') negated = last;
    else if (tokens.includes(word) && !STOPWORDS_ES_SEARCH.has(word)) {
      if (negated) without.add(word);
      last = negated;
      negated = false;
    }
  }
  return [...without];
}

const isWord = (a: string, b: string) => wordSimilarity(a, b) >= CLEAR_WORD_SIMILARITY;

/**
 * `opposite`: one side says «sin» of a word the other one has. `missing`: the
 * customer said «sin» of something the name does not mention.
 */
export function withoutAgreement(said: MatchText, name: MatchText): 'ok' | 'missing' | 'opposite' {
  if (!said.without.length && !name.without.length) return 'ok';
  const denies = (a: MatchText, b: MatchText) =>
    a.without.some((word) =>
      b.tokens.some((other) => !b.without.includes(other) && isWord(word, other)),
    );
  if (denies(said, name) || denies(name, said)) return 'opposite';
  return said.without.every((word) => name.without.some((other) => isWord(word, other)))
    ? 'ok'
    : 'missing';
}

/**
 * The name with the words the customer wrote together: for «cocacola»,
 * «Coca-Cola 400 ml» is «cocacola 400 ml». Only letters, so «15l» never
 * becomes «1.5l», and never across a «sin».
 */
function joinAsSaid(said: MatchText, name: MatchText): MatchText {
  const joinable = (word: string) => /^\p{L}+$/u.test(word) && !name.without.includes(word);
  let tokens = name.tokens;
  for (const word of said.tokens) {
    const wanted = forms(word);
    for (let from = 0; from < tokens.length - 1; from += 1) {
      let run = tokens[from];
      if (!word.startsWith(run) || !joinable(run)) continue;
      for (let to = from + 1; to < tokens.length && run.length < word.length; to += 1) {
        if (!joinable(tokens[to])) break;
        run += tokens[to];
        if (!wanted.includes(run)) continue;
        tokens = [...tokens.slice(0, from), run, ...tokens.slice(to + 1)];
        break;
      }
    }
  }
  return tokens === name.tokens ? name : { ...name, tokens };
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
  const similarity = (name: MatchText): number => {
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
  return (original) => {
    const name = joinAsSaid(said, original);
    const score = similarity(name);
    const agreement = withoutAgreement(said, name);
    if (agreement === 'opposite') return Math.min(score, MAX_OPPOSITE_SCORE);
    return agreement === 'missing' ? Math.min(score, MAX_WEAK_SCORE) : score;
  };
}

/** 0..100, integer. */
export function matchScore(customerText: string, name: string): number {
  return createMatcher(customerText)(matchText(name));
}

/** Its first word is one the customer said. */
const beginsWithSaid = (said: MatchText, name: MatchText): boolean =>
  name.tokens.length > 0 && said.tokens.some((word) => isWord(word, name.tokens[0]));

/**
 * Names that only mention what the customer said stay one point under the best
 * one that begins with it. Without such a name, or with a 100, nothing changes.
 */
function leadingFirst<T>(
  scored: ScoredCandidate<T>[],
  said: MatchText,
  nameOf: (item: T) => MatchText,
): ScoredCandidate<T>[] {
  const textOf = (item: T) => joinAsSaid(said, nameOf(item));
  const best = Math.max(
    0,
    ...scored
      .filter(({ item, score }) => {
        const name = textOf(item);
        return (
          score > MAX_WEAK_SCORE &&
          beginsWithSaid(said, name) &&
          said.tokens.every((word) => name.tokens.some((other) => isWord(word, other)))
        );
      })
      .map(({ score }) => score),
  );
  if (!best) return scored;
  return scored.map((candidate) =>
    candidate.score < 100 &&
    candidate.score >= best &&
    !beginsWithSaid(said, textOf(candidate.item))
      ? { ...candidate, score: best - 1 }
      : candidate,
  );
}

/** Best first; ties by shorter name, then alphabetical, then id: always the same order. */
export function rankCandidates<T extends { id: number; name: string }>(
  items: readonly T[],
  scoreOf: (item: T) => number,
  options: {
    min?: number;
    max?: number;
    /** Puts first the names that begin with what the customer said. */
    leading?: { said: MatchText; textOf: (item: T) => MatchText };
  } = {},
): ScoredCandidate<T>[] {
  const min = options.min ?? MIN_CANDIDATE_SCORE;
  const scored = items
    .map((item) => ({ item, score: scoreOf(item) }))
    .filter((candidate) => candidate.score >= min);
  const { leading } = options;
  return (leading ? leadingFirst(scored, leading.said, leading.textOf) : scored)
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

/** Words of an add-on that do not say which one it is («queso extra»). */
const ADDITION_FILLER = new Set([
  'extra', 'extras', 'adicion', 'adiciones', 'adicional', 'adicionales', 'porcion', 'porciones',
]);
const TIMES: Readonly<Record<string, number>> = { doble: 2, dobles: 2, triple: 3, triples: 3 };
const LEADING_TIMES: Readonly<Record<string, number>> = { dos: 2, tres: 3, '2': 2, '3': 3 };

/** «doble porción de papas» → «de papas», 2 times. */
function additionCore(text: string): { core: string; times: number } {
  let times = 1;
  const words = normalizeSearchText(text).split(' ').filter(Boolean);
  const rest = words.filter((word, index) => {
    const said = TIMES[word] ?? (index === 0 ? LEADING_TIMES[word] : undefined);
    if (said) times = said;
    return !said && !ADDITION_FILLER.has(word);
  });
  return rest.some((word) => !STOPWORDS_ES_SEARCH.has(word))
    ? { core: rest.join(' '), times }
    : { core: words.join(' '), times: 1 };
}

/**
 * The add-on of the store for what the customer asked. `review`: the store has
 * something like it, but which one or how many is for the person to decide.
 */
export function matchAddition<T extends { id: number; name: string }>(
  said: string,
  options: readonly T[],
): { option: T | null; review: boolean } {
  const wanted = additionCore(said);
  const score = createMatcher(wanted.core);
  const cores = new Map(options.map((option) => [option, additionCore(option.name)]));
  const ranked = rankCandidates(options, (option) => score(matchText(cores.get(option)?.core)), {
    max: options.length,
  });
  const winnerOf = (times: number): T | null => {
    const same = ranked.filter(({ item }) => cores.get(item)?.times === times);
    // «Queso» and «Extra queso» tie: the one written like the customer did.
    const literal = same.filter(({ item }) => matchScore(said, item.name) === 100);
    return literal.length === 1 ? literal[0].item : clearWinner(same);
  };
  const exact = winnerOf(wanted.times);
  if (exact) return { option: exact, review: false };
  // «doble queso» in a store with «Queso»: it is charged once and the person
  // sees that the double is still to be decided.
  const single = wanted.times > 1 ? winnerOf(1) : null;
  return { option: single, review: single !== null || ranked.length > 0 };
}
