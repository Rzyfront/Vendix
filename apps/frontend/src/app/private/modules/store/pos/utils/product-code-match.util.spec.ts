import { findByExactCode, findExactMatch } from './product-code-match.util';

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

/** QUI-1535 · la lista empieza por el más barato, no por el que se escribió. */
describe('findExactMatch', () => {
  const small = { id: 1, name: 'Coca Cola 250 ml', sku: 'C-250' };
  const regular = { id: 2, name: 'Coca-Cola', sku: 'C-1' };

  it('prefiere el que se llama exactamente así, sin contar signos ni mayúsculas', () => {
    expect(findExactMatch([small, regular], 'coca cola')).toBe(regular);
  });

  it('el código manda sobre el nombre y un texto parcial no elige ninguno', () => {
    const named = { id: 3, name: 'C-250', sku: 'X' };
    expect(findExactMatch([named, small], 'c-250')).toBe(small);
    expect(findExactMatch([small, regular], 'coca')).toBeUndefined();
    expect(findExactMatch([small, regular], '--')).toBeUndefined();
  });
});
