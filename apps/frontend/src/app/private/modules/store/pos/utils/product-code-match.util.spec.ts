import { findByExactCode } from './product-code-match.util';

/** QUI-1527 · Enter en el buscador del POS agrega el producto de ese código. */
describe('findByExactCode', () => {
  const coffee = { id: 1, sku: 'CAFÉ-001', barcode: '' };
  const shirt = {
    id: 2,
    sku: 'CAM',
    product_variants: [{ sku: 'A-12', barcode: null }, { sku: null, barcode: '7701' }],
  };
  const products = [coffee, shirt];

  it('compara SKU y código de barras, también los de las variantes', () => {
    expect(findByExactCode(products, 'cam')).toBe(shirt);
    expect(findByExactCode(products, 'a-12')).toBe(shirt);
    expect(findByExactCode(products, '7701')).toBe(shirt);
  });

  it('ignora signos y tildes, como el buscador', () => {
    expect(findByExactCode(products, 'cafe 001')).toBe(coffee);
  });

  it('el código idéntico gana al que solo se parece', () => {
    const loose = { sku: 'A 12' };
    const literal = { sku: 'A-12' };
    expect(findByExactCode([loose, literal], 'A-12')).toBe(literal);
  });

  it('un código parcial o solo signos no coincide con nada', () => {
    expect(findByExactCode(products, 'CAFE')).toBeUndefined();
    expect(findByExactCode(products, '--')).toBeUndefined();
  });
});
