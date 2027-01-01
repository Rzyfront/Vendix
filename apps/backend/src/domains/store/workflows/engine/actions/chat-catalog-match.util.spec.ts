import { chatCatalogEntry, matchChatCatalog, queryAlternatives } from './chat-catalog-match.util';

/** QUI-1547 · The AI of a chat finds what the customer asks for in the active catalog. */
const entry = (id: number, name: string, over: Partial<Parameters<typeof chatCatalogEntry>[0]> = {}) =>
  chatCatalogEntry({ id, name, variants: [], categories: [], ...over });

const MENU = [
  entry(1, 'Hamburguesa Clásica'),
  entry(2, 'Hamburguesa Doble Carne'),
  entry(3, 'Perro Caliente Especial'),
  entry(4, 'Papas a la Francesa'),
  entry(5, 'Gaseosa Colombiana 400 ml', { sku: 'GAS-400' }),
  entry(6, 'Jugo de Maracuyá', { categories: ['Bebidas'] }),
  entry(7, 'Café Americano'),
  entry(8, 'Camiseta Básica', { variants: [{ name: 'Talla M / Azul', sku: 'CAM-M' }] }),
  entry(9, 'Limonada de Coco', { categories: ['Bebidas'] }),
];
const names = (query: string) => matchChatCatalog(query, MENU).map((e) => e.name);

describe('QUI-1547 · matchChatCatalog', () => {
  it.each([
    ['hamburguesa clasica', 'Hamburguesa Clásica'],
    ['HAMBURGUESAS CLÁSICAS', 'Hamburguesa Clásica'],
    ['clasica hamburguesa', 'Hamburguesa Clásica'],
    ['doble carne', 'Hamburguesa Doble Carne'],
    ['papas francesas', 'Papas a la Francesa'],
    ['maracuya', 'Jugo de Maracuyá'],
    ['cafe', 'Café Americano'],
    ['gas-400', 'Gaseosa Colombiana 400 ml'],
    ['camiseta azul', 'Camiseta Básica'],
  ])('«%s» finds «%s» first', (query, expected) => {
    expect(names(query)[0]).toBe(expected);
  });

  it('returns every product that matches, not only one', () => {
    expect(names('hamburguesa')).toEqual(
      expect.arrayContaining(['Hamburguesa Clásica', 'Hamburguesa Doble Carne']),
    );
  });

  it('understands everyday synonyms and the category', () => {
    expect(names('hot dog')).toContain('Perro Caliente Especial');
    expect(names('burger')).toContain('Hamburguesa Clásica');
    expect(names('refresco')).toContain('Gaseosa Colombiana 400 ml');
    expect(names('bebidas')).toEqual(expect.arrayContaining(['Jugo de Maracuyá', 'Limonada de Coco']));
  });

  it('says nothing matches instead of inventing', () => {
    expect(names('bicicleta')).toEqual([]);
    expect(names('   ')).toEqual([]);
  });

  it('keeps what the customer wrote as the first alternative', () => {
    expect(queryAlternatives('Dos Gaseosas')[0]).toBe('dos gaseosas');
    expect(queryAlternatives('gaseosas')).toContain('refresco');
    expect(queryAlternatives('gaseosa')).toContain('bebida');
  });
});
