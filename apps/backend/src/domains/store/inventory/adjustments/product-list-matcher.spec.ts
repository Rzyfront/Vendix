import { matchProductList } from './product-list-matcher';

const product = (id: number, name: string, over: object = {}) => ({
  id,
  name,
  sku: null as string | null,
  barcode: null as string | null,
  product_variants: [] as Array<{
    id: number;
    name: string | null;
    sku: string | null;
  }>,
  ...over,
});

const CATALOG = [
  product(1, 'Coca-Cola 400 ml', { sku: 'CC400' }),
  product(2, 'Coca-Cola 1.5 L'),
  product(3, 'Coca-Cola Zero 400 ml'),
  product(4, 'Agua con gas 600 ml'),
  product(5, 'Agua sin gas 600 ml'),
  product(6, 'Cerveza Águila lata'),
  product(7, 'Jugo Hit', {
    product_variants: [
      { id: 71, name: 'Mango', sku: null },
      { id: 72, name: 'Mora', sku: 'HIT-MORA' },
    ],
  }),
];
const match = (input: string) => matchProductList([input], CATALOG)[0];

describe('cruce de una lista dictada contra el catálogo', () => {
  it.each([
    ['coca cola 400', 1],
    ['cocacola 400ml', 1],
    ['cc400', 1],
    ['coca cola zero', 3],
    ['cocacola litro 1.5', 2],
    ['aguas sin gas', 5],
    ['agua con gas', 4],
    ['cervezas aguila', 6],
    ['cervesa aguila', 6],
  ])('«%s» encuentra el producto %i', (input, id) => {
    const result = match(input);
    expect(result.status).toBe('found');
    if (result.status === 'found') expect(result.match.product.id).toBe(id);
  });

  it('encuentra la variante por su nombre o su SKU', () => {
    for (const [input, id] of [
      ['jugo hit mango', 71],
      ['hit-mora', 72],
    ] as const) {
      const result = match(input);
      expect(result.status).toBe('found');
      if (result.status === 'found') expect(result.match.variant?.id).toBe(id);
    }
  });

  it.each([
    ['coca cola', 3],
    ['agua', 2],
    ['jugo hit', 2],
  ])('«%s» es dudoso con %i opciones', (input, options) => {
    const result = match(input);
    expect(result.status).toBe('doubtful');
    if (result.status === 'doubtful')
      expect(result.options).toHaveLength(options);
  });

  it('otro tamaño no se da por encontrado', () => {
    expect(match('coca cola 250').status).toBe('doubtful');
  });

  // Un parecido no es el producto: cargarle existencias al equivocado es peor
  // que preguntar.
  it.each([
    ['agua', ['Aguardiente Antioqueño']],
    ['agua', ['Aguardiente Antioqueño', 'Agua Cristal']],
    ['sal', ['Salsa de tomate']],
    ['ron', ['Ronda familiar']],
    ['cerveza poker botella', ['Cerveza Poker lata']],
    ['coca cola 400', ['Coca-Cola Zero 400 ml']],
    ['cerveza aguila', ['Cerveza Águila Light lata']],
    ['cerveza aguila', ['Cerveza Águila sin alcohol']],
  ])('«%s» contra %j se pregunta', (input, names) => {
    const catalog = names.map((name, i) => product(i + 1, name));
    expect(matchProductList([input], catalog)[0].status).toBe('doubtful');
  });

  it.each([
    ['cerveza poker botella', ['Cerveza Poker lata', 'Cerveza Poker botella']],
    ['tomate', ['Salsa', 'Tomates']],
    ['coca cola', ['Agua', 'Cocacola']],
    ['coca cola zero', ['Coca-Cola', 'Coca-Cola Zero 400 ml']],
    ['agua cristal', ['Pepsi', 'Agua Cristal 600 ml']],
  ])('«%s» elige el segundo de %j', (input, names) => {
    const catalog = names.map((name, i) => product(i + 1, name));
    const result = matchProductList([input], catalog)[0];
    expect(result.status).toBe('found');
    if (result.status === 'found') expect(result.match.product.id).toBe(2);
  });

  it.each(['whisky', '400', '¿?'])('«%s» no existe', (input) => {
    expect(match(input).status).toBe('not_found');
  });
});
