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

  it('«gaseosa» is not «agua con gas» (review r5 m4)', () => {
    const drinks = [
      entry(1, 'Agua con gas', { categories: ['Bebidas'] }),
      entry(2, 'Agua sin gas', { categories: ['Bebidas'] }),
      entry(3, 'Jugo de Mora', { categories: ['Bebidas'] }),
      entry(4, 'Coca-Cola 400 ml', { categories: ['Bebidas'] }),
      entry(5, 'Coca-Cola Zero', { categories: ['Bebidas'] }),
    ];
    const found = matchChatCatalog('gaseosa', drinks).map((e) => e.id);
    expect(found.slice(0, 2).sort()).toEqual([4, 5]);
    expect(matchChatCatalog('agua con gas', drinks)[0].id).toBe(1);
  });

  it('the category brings all of its products and none of another one (review r7 m1, m2)', () => {
    const menu = [
      entry(1, 'Agua con gas', { categories: ['Bebidas'] }),
      entry(2, 'Jugo de Mora', { categories: ['Bebidas'] }),
      entry(3, 'Café Americano', { categories: ['Bebidas calientes'] }),
      entry(4, 'Perro Caliente Especial', { categories: ['Comidas rápidas'] }),
    ];
    const ids = (query: string) => matchChatCatalog(query, menu).map((e) => e.id);
    expect(ids('bebidas').sort()).toEqual([1, 2, 3]);
    expect(ids('perros')).toEqual([4]);
    expect(ids('hot dog')).toEqual([4]);
    expect(ids('perro caliente')).toEqual([4]);
  });

  it('several products in one search bring something of each (review r5 m5)', () => {
    const menu = [
      entry(1, 'Hamburguesa Clásica'),
      entry(2, 'Pan para hamburguesa'),
      entry(3, 'Coca-Cola 400 ml'),
      entry(4, 'Arepa de pollo y queso'),
      entry(5, 'Queso costeño'),
    ];
    const ids = (query: string) => matchChatCatalog(query, menu).map((e) => e.id);
    expect(ids('quiero dos hamburguesas y una coca cola').slice(0, 2)).toEqual([1, 3]);
    expect(ids('arepa de pollo y queso')[0]).toBe(4);
  });

  it('«té» finds the teas, and only them (review r9 m3)', () => {
    const menu = [
      entry(1, 'Té Helado'),
      entry(2, 'Té verde', { categories: ['Bebidas'] }),
      entry(3, 'Café Helado'),
      entry(4, 'Infusión de manzanilla', { categories: ['Tés e infusiones'] }),
      entry(5, 'Hamburguesa Clásica'),
      entry(6, 'Camiseta que te abriga'),
    ];
    const ids = (query: string) => matchChatCatalog(query, menu).map((e) => e.id);
    for (const query of ['te', 'té', 'Tés', 'un te', 'quiero un té']) expect(ids(query).sort()).toEqual([1, 2, 4]);
    expect(ids('té helado')[0]).toBe(1);
    expect(ids('hamburguesa y te').sort()).toEqual([1, 2, 4, 5]);
    expect(ids('te pido una pizza')).toEqual([]);
  });

  it('«cerveza» does not bring «Coca-Cola» nor «pollo» (review r9 n1)', () => {
    const menu = [entry(1, 'Cerveza Águila'), entry(2, 'Coca-Cola 400 ml'), entry(3, 'Chuzo de Pollo')];
    expect(matchChatCatalog('cerveza', menu).map((e) => e.id)).toEqual([1]);
    expect(matchChatCatalog('pola', menu).map((e) => e.id)[0]).toBe(1);
  });

  it('a name written in two words, «champú» and «motilado» (review r11 m4)', () => {
    const menu = [
      entry(1, 'Papas a la Francesa'),
      entry(2, 'Salchipapa Especial'),
      entry(3, 'Shampoo Anticaspa'),
      entry(4, 'Corte de Cabello'),
      entry(5, 'Champiñones'),
    ];
    const ids = (query: string) => matchChatCatalog(query, menu).map((e) => e.id);
    for (const query of ['salchi papas', 'salchi papa', 'quiero dos salchi papas', 'salchipapas']) expect(ids(query)[0]).toBe(2);
    expect(ids('papas')[0]).toBe(1);
    for (const query of ['champú', 'champu', 'shampu']) expect(ids(query)).toEqual([3]);
    for (const query of ['motilado', 'un motilado', 'corte de pelo']) expect(ids(query)[0]).toBe(4);
    expect(ids('champiñones')).toEqual([5]);
  });

  it('keeps what has the first word they asked for, after a better match (review r16 m2)', () => {
    const found = (query: string, ...menu: string[]) => matchChatCatalog(query, menu.map((name, i) => entry(i + 1, name))).map((e) => e.name);
    for (const query of ['papas fritas', 'quiero unas papas fritas', 'papitas fritas']) expect(found(query, 'Yuca Frita', 'Papas a la Francesa', 'Arroz')[0]).toBe('Papas a la Francesa');
    expect(found('papas a la francesa', 'Papas Fritas', 'Yuca Frita')[0]).toBe('Papas Fritas');
    expect(found('pollo apanado', 'Pescado Apanado', 'Pollo Asado', 'Chuzo de Pollo', 'Carne')).toEqual(['Pescado Apanado', 'Pollo Asado', 'Chuzo de Pollo']);
    expect(found('quiero un pollo apanado', 'Pescado Apanado', 'Pollo Asado')).toContain('Pollo Asado');
    expect(found('pollo apanado', 'Pollo Apanado', 'Pollo Asado')[0]).toBe('Pollo Apanado');
  });

  it('«con» brings the other product too, unless the first one already has it (review r18 n1)', () => {
    const found = (query: string, ...menu: string[]) => matchChatCatalog(query, menu.map((name, i) => entry(i + 1, name))).map((e) => e.name);
    const menu = ['Hamburguesa Doble', 'Papas a la Francesa', 'Coca Cola 400 ml', 'Café con Leche', 'Agua con Gas', 'Limonada'];
    expect(found('Hamburguesa doble con papas y una coca cola', ...menu).slice(0, 3)).toEqual(['Hamburguesa Doble', 'Papas a la Francesa', 'Coca Cola 400 ml']);
    expect(found('hamburguesa doble con papas', ...menu)).toEqual(['Hamburguesa Doble', 'Papas a la Francesa']);
    expect(found('café con leche', ...menu)).toEqual(['Café con Leche']);
    expect(found('agua con gas', ...menu)[0]).toBe('Agua con Gas');
    expect(found('hamburguesa doble con tocineta', ...menu)).toEqual(['Hamburguesa Doble']);
  });

  it('resembling another word of the name is not a match (review r20 m3, n1)', () => {
    const menu = [
      entry(1, 'Camiseta Básica Negra', { variants: [{ name: 'Talla M' }, { name: 'Talla L' }] }),
      entry(2, 'Alitas x 12'),
      entry(3, 'Ensalada César'),
      entry(4, 'Manicure Tradicional'),
      entry(5, 'Malteada de Fresa'),
      entry(6, 'Hamburguesa Doble'),
      entry(7, 'Torta de Chocolate'),
      entry(8, 'Pizza Hawaiana'),
    ];
    const found = (query: string) => matchChatCatalog(query, menu).map((e) => e.name);
    for (const query of ['alas', 'Alas', 'quiero unas alas', 'alitas', 'alita']) expect(found(query)).toEqual(['Alitas x 12']);
    expect(matchChatCatalog('alas', menu.filter(({ id }) => id !== 2))).toEqual([]);
    expect(found('talla m')).toEqual(['Camiseta Básica Negra']);
    expect(found('hamburguesa y alas').sort()).toEqual(['Alitas x 12', 'Hamburguesa Doble']);
    for (const query of ['uñas', 'Uñas', 'quiero hacerme las uñas']) expect(found(query)).toEqual(['Manicure Tradicional']);
    expect(found('unas hamburguesas')).toEqual(['Hamburguesa Doble']);
    expect(found('un batido')).toEqual(['Malteada de Fresa']);
    expect(found('cola')).toEqual([]);
    // A typo is still the same word.
    for (const [query, name] of [['amburguesa', 'Hamburguesa Doble'], ['hamburgesas', 'Hamburguesa Doble'], ['piza', 'Pizza Hawaiana'], ['ensalda', 'Ensalada César'], ['maltiada', 'Malteada de Fresa']]) expect(found(query)[0]).toBe(name);
  });

  it('review r24 (n1): «burguer», «peluqueria» and the menu find what the store sells', () => {
    const entry = (id: number, name: string, category: string) => chatCatalogEntry({ id, name, variants: [], categories: [category] });
    const food = [entry(1, 'Gaseosa 400 ml', 'Bebidas'), entry(2, 'Hamburguesa Doble', 'Hamburguesas'), entry(3, 'Menú del día', 'Almuerzos')];
    const found = (query: string, list = food) => matchChatCatalog(query, list).map((e) => e.id);
    expect(found('burguer')).toEqual([2]);
    for (const query of ['menu', 'Menú', 'el menú', 'me muestras la carta', 'muéstrame el catálogo']) expect(found(query).sort()).toEqual([1, 2, 3]);
    expect(found('menu')[0]).toBe(3);
    for (const query of ['que tienes de comer', '¿Qué tienes de comer?', 'qué hay para almorzar']) expect(found(query)).toEqual([2, 3]);
    expect(found('que tienes de tomar')).toEqual([1]);
    expect(found('menu del dia')).toEqual([3]);
    const salon = [entry(1, 'Corte de cabello', 'Cabello'), entry(2, 'Manicure', 'Uñas')];
    expect(found('peluqueria', salon)).toEqual([1]);
    expect(found('corte de cabello', salon)).toEqual([1]);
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

  it('review r21 (m8): handles -es plurals in synonyms', () => {
    expect(queryAlternatives('celulares')).toContain('smartphone');
    expect(queryAlternatives('pantalones')).toContain('jean');
    expect(queryAlternatives('televisores')).toContain('tv');
    expect(queryAlternatives('computadores')).toContain('laptop');
    expect(queryAlternatives('pasteles')).toContain('torta');
  });
});
