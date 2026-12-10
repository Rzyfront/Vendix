import { codePrefixesParam } from './chart-account-prefixes.util';

/**
 * r2 H3 — the account selector sends its allowed prefixes to the server, so
 * the first page is made of allowed accounts instead of opening empty.
 */
describe('codePrefixesParam', () => {
  it('une, ordena y quita duplicados', () => {
    expect(codePrefixesParam(['7', '5', '6', '5'])).toBe('5,6,7');
  });

  it('sin prefijos no hay filtro', () => {
    expect(codePrefixesParam([])).toBeNull();
    expect(codePrefixesParam(undefined)).toBeNull();
  });

  it('descarta valores que no son códigos PUC', () => {
    expect(codePrefixesParam(['1592', ' ', 'abc'])).toBe('1592');
  });

  it('r3 H8/H10: conserva las exclusiones «!prefijo»', () => {
    expect(codePrefixesParam(['5', '6', '7', '!59', '!54', '!x'])).toBe('!54,!59,5,6,7');
  });
});
