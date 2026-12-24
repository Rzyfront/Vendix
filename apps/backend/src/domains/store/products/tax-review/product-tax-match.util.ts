import type { FiscalCategorySuggestion } from '../../official-fiscal/official-fiscal-query.service';

/**
 * QUI-1209 — empareja un producto con una categoría de la tabla oficial por su
 * nombre. Es deliberadamente simple y explicable: cuenta palabras completas del
 * nombre de la categoría o de sus ejemplos. Ante la duda baja la confianza, y
 * con confianza baja no se cambia nada.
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
  product: { name: string; product_type?: string | null },
  categories: readonly FiscalCategorySuggestion[],
): TaxCategoryMatch | null {
  const words = taxTokens(product.name);
  if (!words.length) return null;
  const present = new Set(words);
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
      // Varias palabras > la primera palabra del nombre > una palabra suelta.
      const value =
        tokens.length > 1 ? 10 + tokens.length : tokens[0] === words[0] ? 2 : 1;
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
  const alternatives = rest.filter(
    (row) => row.item.tax.code !== first.item.tax.code,
  );
  return {
    suggestion: first.item,
    matched: first.phrase,
    alternatives: alternatives.map((row) => row.item.category.name),
    confidence:
      alternatives.length || bestScore === 1 || altered
        ? 'baja'
        : bestScore > 10
          ? 'alta'
          : 'media',
  };
}
