import { normalizeSearchText } from '@common/utils/search-text.util';

/**
 * Cruza una lista dictada («coca cola 400», «aguas sin gas») contra el
 * catálogo ya cargado en memoria: una lista de 34 nombres no hace 34 consultas.
 *
 * Es conservador: solo da por encontrado lo que tiene un único candidato
 * claro. Lo demás vuelve como dudoso con sus opciones, para preguntarlo junto.
 */

export interface MatchableVariant {
  id: number;
  name: string | null;
  sku: string | null;
  barcode?: string | null;
}

export interface MatchableProduct {
  id: number;
  name: string;
  sku: string | null;
  barcode?: string | null;
  product_variants?: MatchableVariant[];
}

export interface ListMatch<P extends MatchableProduct> {
  product: P;
  variant: P extends { product_variants?: Array<infer V> } ? V | null : null;
}

export type ListMatchResult<P extends MatchableProduct> =
  | { status: 'found'; input: string; match: ListMatch<P> }
  | { status: 'doubtful'; input: string; options: ListMatch<P>[] }
  | { status: 'not_found'; input: string };

/** Artículos y preposiciones sin valor. «con» y «sin» sí distinguen (gas, azúcar). */
const NOISE = new Set([
  'de',
  'del',
  'la',
  'las',
  'el',
  'los',
  'un',
  'una',
  'y',
  'e',
  'en',
  'para',
]);

/** Que falten o sobren no cambia de qué producto se habla. */
const UNIT_WORDS = new Set([
  'ml',
  'cc',
  'l',
  'lt',
  'lts',
  'litro',
  'g',
  'gr',
  'grs',
  'gramo',
  'kg',
  'oz',
  'und',
  'unidad',
  'x',
  'botella',
  'lata',
  'presentacion',
]);

/** Dos envases distintos son dos productos: «botella» nunca es «lata». */
const CONTAINERS = ['botella', 'lata'];

/**
 * Si el catálogo las tiene y la persona no las dijo, es otra versión del
 * producto: «coca cola 400» no es la Zero aunque sea la única que haya.
 */
const VERSION_WORDS = new Set(
  [
    'zero',
    'cero',
    'light',
    'lite',
    'diet',
    'dieta',
    'dietetica',
    'dietetico',
    'sin',
    'descafeinado',
    'descafeinada',
    'deslactosado',
    'deslactosada',
    'integral',
  ].map(singular),
);

const MAX_OPTIONS = 5;
const MIN_COVERAGE = 0.5;

/** Quita el plural simple: «cervezas» → «cerveza», «limones» → «limon». */
function singular(word: string): string {
  if (word.length > 4 && word.endsWith('es') && !/[aeiou]/.test(word.at(-3)!)) {
    return word.slice(0, -2);
  }
  return word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : word;
}

/** «400ml» → «400», «ml»; «1.5L» → «1», «5», «l». */
function tokens(text: string): string[] {
  const words = normalizeSearchText(text)
    .replace(/(\p{N})(\p{L})/gu, '$1 $2')
    .replace(/(\p{L})(\p{N})/gu, '$1 $2')
    .split(' ')
    .filter((word) => word && !NOISE.has(word))
    .map((word) => (/^\d+$/.test(word) ? word : singular(word)));
  return [...new Set(words)];
}

/** Un solo error de escritura (cambiar, sobrar o faltar una letra). */
function oneTypoApart(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const restA = a.slice(i);
  const restB = b.slice(i);
  return (
    restA.slice(1) === restB.slice(1) ||
    restA.slice(1) === restB ||
    restA === restB.slice(1)
  );
}

interface Candidate<P extends MatchableProduct> {
  match: ListMatch<P>;
  words: string[];
  joined: string;
  codes: string[];
}

/** Palabras seguidas pegadas: «coca cola» → «cocacola». */
function glued(words: readonly string[]): Map<string, string[]> {
  const runs = new Map<string, string[]>();
  for (let start = 0; start < words.length; start++) {
    for (const size of [2, 3]) {
      const run = words.slice(start, start + size);
      if (run.length === size) runs.set(run.join(''), run);
    }
  }
  return runs;
}

/**
 * La misma palabra de verdad: igual, plural, pegada («cocacola») o con un error
 * de escritura. «agua» dentro de «aguardiente» solo es un parecido.
 */
function sameWord(
  word: string,
  words: readonly string[],
  query: readonly string[],
): boolean {
  if (words.includes(word)) return true;
  if (/^\d+$/.test(word)) return false;
  if (glued(words).has(word)) return true;
  for (const [run, parts] of glued(query)) {
    if (parts.includes(word) && words.includes(run)) return true;
  }
  return words.some(
    (other) =>
      !/^\d+$/.test(other) &&
      // «tomates» queda en «tomat»: es el plural de «tomate».
      (other === `${word}e` ||
        word === `${other}e` ||
        (word.length >= 5 && other.length >= 5 && oneTypoApart(word, other))),
  );
}

/** Se pidió un envase y el candidato nombra otro. */
function otherContainer(
  query: readonly string[],
  words: readonly string[],
): boolean {
  const asked = CONTAINERS.filter((word) => query.includes(word));
  const own = CONTAINERS.filter((word) => words.includes(word));
  return (
    asked.length > 0 &&
    own.length > 0 &&
    !asked.some((word) => own.includes(word))
  );
}

function wordMatches(word: string, candidate: Candidate<any>): boolean {
  if (candidate.words.includes(word)) return true;
  // Un número distinto es otro tamaño: nunca se aproxima.
  if (/^\d+$/.test(word)) return false;
  if (word.length >= 4 && candidate.joined.includes(word)) return true;
  return candidate.words.some(
    (other) =>
      !/^\d+$/.test(other) &&
      ((other.length >= 4 && word.startsWith(other)) ||
        (word.length >= 3 && other.startsWith(word)) ||
        (word.length >= 5 && other.length >= 5 && oneTypoApart(word, other))),
  );
}

export function matchProductList<P extends MatchableProduct>(
  inputs: readonly string[],
  catalog: readonly P[],
): ListMatchResult<P>[] {
  const candidates: Candidate<P>[] = catalog.flatMap((product) => {
    const variants = product.product_variants ?? [];
    return (variants.length ? variants : [null]).map((variant) => {
      const words = tokens(`${product.name} ${variant?.name ?? ''}`);
      return {
        match: { product, variant } as ListMatch<P>,
        words,
        joined: words.join(''),
        codes: [variant?.sku, variant?.barcode, product.sku, product.barcode]
          .filter((code): code is string => !!code)
          .map((code) => code.trim().toLowerCase()),
      };
    });
  });

  return inputs.map((input): ListMatchResult<P> => {
    const code = input.trim().toLowerCase();
    const byCode = candidates.filter((row) => row.codes.includes(code));
    if (byCode.length) return decide(input, byCode);

    const query = tokens(input);
    if (!query.length) return { status: 'not_found', input };
    const joinedQuery = query.join('');

    const scored = candidates
      .map((candidate) => {
        const hits = query.filter((word) => wordMatches(word, candidate));
        // Las unidades sueltas no emparejan nada por sí mismas.
        const meaningful = query.filter((word) => !UNIT_WORDS.has(word));
        const covered = meaningful.filter((word) => hits.includes(word));
        const extra = candidate.words.filter(
          (word) =>
            !UNIT_WORDS.has(word) &&
            !query.some((own) => sameWord(own, [word], query)) &&
            !(
              word.length >= 3 &&
              !/^\d+$/.test(word) &&
              joinedQuery.includes(word)
            ),
        );
        return {
          candidate,
          coverage: meaningful.length ? covered.length / meaningful.length : 0,
          hasName: covered.some((word) => !/^\d+$/.test(word)),
          extra: extra.length,
          otherVersion: extra.some((word) => VERSION_WORDS.has(word)),
          sure:
            !otherContainer(query, candidate.words) &&
            covered.every((word) => sameWord(word, candidate.words, query)),
        };
      })
      .filter((row) => row.hasName && row.coverage >= MIN_COVERAGE)
      .sort((a, b) => b.coverage - a.coverage || a.extra - b.extra);

    if (!scored.length) return { status: 'not_found', input };
    const complete = scored.filter((row) => row.coverage === 1);
    const exact = complete.filter((row) => row.sure && row.extra === 0);
    if (exact.length === 1) return decide(input, [exact[0].candidate]);
    // Un único parecido que no es la misma palabra, o que es otra versión del
    // producto, se pregunta: no se asume.
    if (
      !exact.length &&
      complete.length === 1 &&
      complete[0].sure &&
      !complete[0].otherVersion
    ) {
      return decide(input, [complete[0].candidate]);
    }
    const pool = exact.length ? exact : complete.length ? complete : scored;
    return {
      status: 'doubtful',
      input,
      options: pool.slice(0, MAX_OPTIONS).map((row) => row.candidate.match),
    };
  });
}

function decide<P extends MatchableProduct>(
  input: string,
  matches: Candidate<P>[],
): ListMatchResult<P> {
  return matches.length === 1
    ? { status: 'found', input, match: matches[0].match }
    : {
        status: 'doubtful',
        input,
        options: matches.slice(0, MAX_OPTIONS).map((row) => row.match),
      };
}
