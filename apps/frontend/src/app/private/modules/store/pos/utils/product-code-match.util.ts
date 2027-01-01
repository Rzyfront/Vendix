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

/**
 * QUI-1535 — el del código escrito o, si no es un código, el que se llama
 * exactamente así: «Coca Cola» no es «Coca Cola 250 ml», aunque cueste menos.
 */
export function findExactMatch<
  T extends CodedItem & { name?: string | null; product_variants?: CodedItem[] | null },
>(products: readonly T[], query: string): T | undefined {
  const name = foldCode(query);
  return (
    findByExactCode(products, query) ??
    (name ? products.find((product) => foldCode(product.name) === name) : undefined)
  );
}
