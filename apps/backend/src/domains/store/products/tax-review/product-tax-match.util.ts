import type { FiscalCategorySuggestion } from '../../official-fiscal/official-fiscal-query.service';

/**
 * QUI-1209 — empareja un producto con una categoría de la tabla oficial por su
 * nombre. Es deliberadamente simple y explicable: cuenta palabras completas del
 * nombre de la categoría o de sus ejemplos. Ante la duda baja la confianza, y
 * con confianza baja no se cambia nada.
 *
 * «Alta» exige que el nombre EMPIECE por la frase oficial y que lo que sobre sea
 * neutro (marca, tamaño, presentación): «Hamburguesa carne de res» no es carne
 * de res, y «Leche entera chocolatada» puede no ser leche.
 */
export type TaxConfidence = 'alta' | 'media' | 'baja';

export const TAX_CONFIDENCES: readonly TaxConfidence[] = ['alta', 'media', 'baja'];

export interface TaxCategoryMatch {
  suggestion: FiscalCategorySuggestion;
  confidence: TaxConfidence;
  /** Frase de la tabla que coincidió: «Queso campesino». */
  matched: string;
  /** Otras categorías igual de parecidas, con otro impuesto. */
  alternatives: string[];
  /** Palabras del nombre que la tabla no explica: «chocolatada», «labial». */
  extra: string[];
  /** El nombre empieza por una frase oficial de varias palabras. */
  exact_phrase: boolean;
}

/** Categorías que solo aplican a servicios y a comida preparada en el local. */
export const SERVICE_FISCAL_CODES: ReadonlySet<string> = new Set([
  'SALUD',
  'EDUCACION',
  'TRANSPORTE',
  'ARRIENDO_VIVIENDA',
  'SERVICIOS',
  'HOTEL',
]);
export const PREPARED_FISCAL_CODES: ReadonlySet<string> = new Set([
  'RESTAURANTE',
  'BAR',
  'CAFETERIA',
  'FRANQUICIA',
]);

const STOPWORDS = new Set([
  'a', 'al', 'con', 'de', 'del', 'el', 'en', 'la', 'las', 'lo', 'los', 'o',
  'para', 'por', 'que', 'sin', 'su', 'un', 'una', 'y', 'otro', 'otra', 'otros',
  'otras', 'similar', 'similares',
]);

/**
 * Palabras que cambian lo que el producto es: «papa frita» no es papa fresca, ni
 * «agua oxigenada» es agua. Si aparecen y la tabla no las nombra, hay duda.
 */
const CHANGES_NATURE = new Set(
  [
    'frito', 'frita', 'fritas', 'helado', 'helada', 'condensada', 'saborizada',
    'saborizado', 'sabor', 'colonia', 'oxigenada', 'micelar', 'tonica', 'barra',
    'barras', 'snack', 'pasabocas', 'relleno', 'rellena', 'dulce', 'mermelada',
    'jugo', 'nectar', 'salsa', 'crema', 'mantequilla', 'torta', 'galleta',
    'harina', 'aceite', 'polvo', 'conserva', 'enlatado', 'enlatada', 'ahumado',
    'ahumada', 'apanado', 'apanada', 'precocido', 'precocida', 'jabon',
    'shampoo', 'juguete', 'licor', 'vino', 'mascota', 'perro', 'gato',
  ].map(singular),
);

/** Palabras que no cambian lo que el producto es: presentación y tamaño. */
const NEUTRAL = new Set(
  [
    'bolsa', 'caja', 'paquete', 'paca', 'botella', 'garrafa', 'bandeja',
    'cubeta', 'unidad', 'und', 'docena', 'gramo', 'gr', 'grs', 'kilo', 'kg',
    'libra', 'lb', 'litro', 'lt', 'ml', 'cc', 'oz', 'grande', 'mediano',
    'mediana', 'pequeño', 'pequeña', 'familiar', 'fresco', 'fresca',
    'nacional', 'tradicional', 'aa', 'aaa',
    // Marcas de venta general cuyo nombre no dice otra cosa.
    'alpina', 'colanta', 'alqueria', 'parmalat', 'freskaleche', 'diana', 'roa',
    'florhuila', 'kikes', 'bimbo', 'comapan', 'refisal', 'brisa', 'norma',
    'scribe', 'mirado',
  ].flatMap(taxTokens),
);

const isNeutral = (word: string) => /^x?\d/.test(word) || NEUTRAL.has(word);

/** Quita tildes, signos y plurales sencillos: «Huevos» y «huevo» son lo mismo. */
export function taxTokens(text: string | null | undefined): string[] {
  return (text ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !STOPWORDS.has(word))
    .map(singular);
}

function singular(word: string): string {
  if (/^\d/.test(word) || word.length < 4) return word;
  if (/[^aeiou]es$/.test(word) && word.length > 5) return word.slice(0, -2);
  return word.endsWith('s') ? word.slice(0, -1) : word;
}

const kindOf = (code: string): 'service' | 'prepared' | 'good' =>
  SERVICE_FISCAL_CODES.has(code)
    ? 'service'
    : PREPARED_FISCAL_CODES.has(code)
      ? 'prepared'
      : 'good';

/** Naturaleza del producto según su tipo (`product_type`). */
export function productKind(
  product_type: string | null | undefined,
): 'service' | 'prepared' | 'good' {
  if (product_type === 'service') return 'service';
  return product_type === 'prepared' ? 'prepared' : 'good';
}

export function fiscalCodeKind(code: string) {
  return kindOf(code);
}

export function matchTaxCategory(
  product: {
    name: string;
    product_type?: string | null;
    /** Marca registrada del producto: sus palabras no generan duda. */
    brand?: string | null;
  },
  categories: readonly FiscalCategorySuggestion[],
): TaxCategoryMatch | null {
  const words = taxTokens(product.name);
  if (!words.length) return null;
  const present = new Set(words);
  const brand = new Set(taxTokens(product.brand));
  // Lo que el producto es: «Bolsa leche entera» empieza por «leche».
  const head = words.find((word) => !isNeutral(word)) ?? words[0];
  const kind = productKind(product.product_type);

  let best: Array<{ item: FiscalCategorySuggestion; phrase: string }> = [];
  let bestScore = 0;
  for (const item of categories) {
    // Un bien nunca se compara con categorías de servicios, y al revés: la
    // palabra «casa» no convierte un juguete en un arriendo.
    if (kindOf(item.category.code) !== kind) continue;
    let score = 0;
    let phrase = '';
    for (const text of [item.category.name, ...item.category.data.examples]) {
      const tokens = [...new Set(taxTokens(text))];
      if (!tokens.length || !tokens.every((token) => present.has(token))) {
        continue;
      }
      // Varias palabras > una palabra. Si el nombre no empieza por ella, es
      // una mención («Pizza pan tajado») y vale lo mínimo.
      const value =
        tokens[0] !== head ? 1 : tokens.length > 1 ? 10 + tokens.length : 2;
      if (value > score) {
        score = value;
        phrase = text;
      }
    }
    if (score === 0 || score < bestScore) continue;
    if (score > bestScore) best = [];
    bestScore = score;
    best.push({ item, phrase });
  }
  if (!best.length) return null;

  const [first, ...rest] = best;
  const named = new Set(taxTokens(first.phrase));
  const altered = words.some(
    (word) => CHANGES_NATURE.has(word) && !named.has(word),
  );
  // Los demás ejemplos de la categoría también la describen: «carne molida».
  const known = new Set([
    ...named,
    ...first.item.category.data.examples.flatMap(taxTokens),
  ]);
  const extra = [
    ...new Set(
      words.filter(
        (word) => !known.has(word) && !isNeutral(word) && !brand.has(word),
      ),
    ),
  ];
  const alternatives = rest.filter(
    (row) => row.item.tax.code !== first.item.tax.code,
  );
  return {
    suggestion: first.item,
    matched: first.phrase,
    alternatives: alternatives.map((row) => row.item.category.name),
    extra,
    exact_phrase: bestScore > 10,
    confidence:
      alternatives.length || bestScore === 1 || altered
        ? 'baja'
        : bestScore > 10 && !extra.length
          ? 'alta'
          : 'media',
  };
}
