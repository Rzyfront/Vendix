import { normalizeText } from '../../../../../shared/utils/highlight-parts';

interface CodedItem {
  sku?: string | null;
  barcode?: string | null;
}

/** Igual que el buscador del servidor: «CAFE 001» y «café-001» son el mismo código. */
const foldCode = (value: string | null | undefined): string =>
  normalizeText(value)
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const literalCode = (value: string | null | undefined): string =>
  String(value ?? '')
    .trim()
    .toLowerCase();

/**
 * Producto cuyo SKU o código de barras (propio o de una variante) es el texto
 * escrito. El texto idéntico gana al que solo coincide sin signos ni tildes.
 */
export function findByExactCode<
  T extends CodedItem & { product_variants?: CodedItem[] | null },
>(products: readonly T[], query: string): T | undefined {
  for (const clean of [literalCode, foldCode]) {
    const code = clean(query);
    if (!code) continue;
    const match = products.find((product) =>
      [product, ...(product.product_variants ?? [])].some(
        (item) => clean(item.sku) === code || clean(item.barcode) === code,
      ),
    );
    if (match) return match;
  }
  return undefined;
}
