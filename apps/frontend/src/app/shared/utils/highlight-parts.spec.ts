import { highlightParts, highlightTokenParts, searchTokens } from './highlight-parts';

describe('highlight-parts', () => {
  describe('searchTokens', () => {
    it('splits on whitespace and drops accents and case', () => {
      expect(searchTokens('  Cuota   PROVEEDOR ')).toEqual(['cuota', 'proveedor']);
      expect(searchTokens('Nómina')).toEqual(['nomina']);
    });

    it('returns no token for an empty or blank search', () => {
      expect(searchTokens('')).toEqual([]);
      expect(searchTokens('   ')).toEqual([]);
      expect(searchTokens(undefined)).toEqual([]);
    });
  });

  describe('highlightTokenParts', () => {
    it('highlights every token apart', () => {
      expect(highlightTokenParts('Cuota a proveedor por vencer', 'cuota proveedor')).toEqual([
        { text: 'Cuota', hit: true },
        { text: ' a ', hit: false },
        { text: 'proveedor', hit: true },
        { text: ' por vencer', hit: false },
      ]);
    });

    it('ignores accents and merges overlapping matches', () => {
      expect(highlightTokenParts('Nómina por pagar', 'nomina nom')).toEqual([
        { text: 'Nómina', hit: true },
        { text: ' por pagar', hit: false },
      ]);
    });

    it('returns the text untouched without tokens or hits', () => {
      expect(highlightTokenParts('Caja', '')).toEqual([{ text: 'Caja', hit: false }]);
      expect(highlightTokenParts('Caja', 'banco')).toEqual([{ text: 'Caja', hit: false }]);
    });
  });

  it('keeps the single-term highlight of the accounting finder', () => {
    expect(highlightParts('Cuenta por pagar', 'cuenta por')).toEqual([
      { text: 'Cuenta por', hit: true },
      { text: ' pagar', hit: false },
    ]);
  });
});
