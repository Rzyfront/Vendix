import {
  clearWinner,
  matchAddition,
  matchScore,
  matchStatus,
  matchText,
  rankCandidates,
} from './chat-order-match.util';

const rank = (said: string, names: string[]) =>
  rankCandidates(
    names.map((name, index) => ({ id: index + 1, name })),
    (item) => matchScore(said, item.name),
  );

describe('QUI-1312 · coincidencia entre lo que escribe el cliente y el catálogo', () => {
  it('ignora mayúsculas, acentos, plurales, orden y espacios', () => {
    expect(matchScore('hamburguesas clasicas', 'Hamburguesa Clásica')).toBe(100);
    expect(matchScore('clásica hamburguesa', 'Hamburguesa Clásica')).toBe(100);
    expect(matchScore('cocacola', 'Coca-Cola')).toBe(100);
    expect(matchScore('panes', 'Pan')).toBe(100);
  });

  it('«cocacola» encuentra «Coca-Cola 400 ml» igual que «coca cola»', () => {
    const name = 'Coca-Cola 400 ml';
    expect(matchScore('cocacola', name)).toBe(matchScore('coca cola', name));
    expect(matchStatus(rank('cocacola', [name]))).toBe('sure');
    expect(matchStatus(rank('cocacolas', [name, 'Coca-Cola 1.5 L']))).toBe('doubtful');
    expect(rank('cocacola 400', [name, 'Coca-Cola 250 ml'])[0].item.name).toBe(name);
  });

  it('juntar palabras no confunde medidas ni borra un «sin»', () => {
    expect(matchStatus(rank('coca 15l', ['Coca 1.5L retornable']))).not.toBe('sure');
    expect(matchStatus(rank('singas', ['Agua sin gas']))).not.toBe('sure');
    expect(matchStatus(rank('cocacola', ['Cocada', 'Chocolate']))).not.toBe('sure');
  });

  it('da siempre el mismo número y orden, sin importar cómo llegue el catálogo', () => {
    const names = ['Coca-Cola 400ml', 'Coca-Cola 1.5L', 'Coca-Cola Zero 400ml', 'Agua'];
    const byName = (list: string[]) =>
      rank('una coca', list).map((c) => [c.item.name, c.score]);
    expect(byName(names)).toEqual(byName([...names].reverse()));
  });

  it('un nombre ambiguo muestra todas las opciones razonables y queda dudoso', () => {
    const ranked = rank('hamburguesa', [
      'Hamburguesa Clásica',
      'Hamburguesa Doble Carne',
      'Hamburguesa BBQ',
      'Perro Caliente',
    ]);
    expect(ranked.map((c) => c.item.name)).toEqual([
      'Hamburguesa BBQ',
      'Hamburguesa Clásica',
      'Hamburguesa Doble Carne',
    ]);
    expect(matchStatus(ranked)).toBe('doubtful');
  });

  it('el nombre exacto gana aunque otros lo contengan', () => {
    const ranked = rank('hamburguesa doble', ['Hamburguesa Doble', 'Hamburguesa Doble Queso']);
    expect(ranked[0].score).toBe(100);
    expect(matchStatus(ranked)).toBe('sure');
  });

  it('tolera errores de escritura', () => {
    const ranked = rank('hamburgesa', ['Hamburguesa', 'Gaseosa']);
    expect(ranked).toHaveLength(1);
    expect(ranked[0].score).toBeGreaterThanOrEqual(80);
    expect(ranked[0].score).toBeLessThan(100);
  });

  it.each([
    ['agua', ['Aguacate', 'Aguardiente', 'Agua Cristal sin gas botella 600ml'], 'Agua Cristal sin gas botella 600ml'],
    ['pan', ['Panela', 'Pan tajado integral', 'Pan de queso grande'], 'Pan de queso grande'],
    ['sal', ['Salchipapa', 'Sal refinada marina gruesa'], 'Sal refinada marina gruesa'],
    ['coca', ['Cocada', 'Coca-Cola 400ml', 'Coca-Cola 1.5L'], 'Coca-Cola 1.5L'],
    ['café', ['Cafetera', 'Café americano'], 'Café americano'],
    ['agua cristal', ['Aguacate Cristal', 'Agua Cristal sin gas botella familiar retornable'], 'Agua Cristal sin gas botella familiar retornable'],
  ])('«%s»: la palabra exacta gana a la que solo empieza igual', (said, names, expected) => {
    expect(rank(said, names)[0].item.name).toBe(expected);
  });

  it.each([
    ['agua', 'Aguacate'],
    ['pan', 'Panela'],
    ['naranja', 'Naranjada'],
    ['cola', 'Chocolate'],
    ['agua cristal', 'Aguacate Cristal'],
  ])('«%s» nunca da «%s» como seguro, aunque sea lo único', (said, name) => {
    expect(matchStatus(rank(said, [name]))).not.toBe('sure');
  });

  it.each([
    ['agua sin gas', ['Agua con gas', 'Agua sin gas'], 'Agua sin gas'],
    ['agua con gas', ['Agua sin gas', 'Agua con gas'], 'Agua con gas'],
    ['yogurt sin azúcar ni lactosa', ['Yogurt con azúcar y lactosa', 'Yogurt sin azúcar sin lactosa'], 'Yogurt sin azúcar sin lactosa'],
  ])('«%s»: gana el que dice lo mismo, no el contrario', (said, names, expected) => {
    const ranked = rank(said, names);
    expect(ranked[0].item.name).toBe(expected);
    expect(matchStatus(ranked)).toBe('sure');
  });

  it.each([
    ['agua sin gas', 'Agua con gas'],
    ['agua con gas', 'Agua sin gas'],
    ['yogurt sin azúcar', 'Yogurt con azúcar'],
    ['yogurt sin azúcar', 'Yogurt azúcar'],
    ['pan sin gluten', 'Pan con gluten'],
  ])('«%s» muestra «%s», pero no lo elige aunque sea lo único', (said, name) => {
    const ranked = rank(said, [name]);
    expect(matchStatus(ranked)).toBe('doubtful');
    // La ventana elige sola desde 65.
    expect(ranked[0].score).toBeLessThan(65);
  });

  it('si el nombre no dice el «sin» del cliente, nunca es seguro', () => {
    expect(matchStatus(rank('yogurt griego natural alpina sin azúcar', ['Yogurt griego natural alpina']))).toBe('doubtful');
    expect(matchStatus(rank('agua', ['Agua sin gas']))).toBe('sure');
  });

  describe('productos que empiezan por lo que dijo el cliente', () => {
    const products = (said: string, names: string[]) =>
      rankCandidates(
        names.map((name, index) => ({ id: index + 1, name })),
        (item) => matchScore(said, item.name),
        { leading: { said: matchText(said), textOf: (item) => matchText(item.name) } },
      );

    it.each([
      ['hamburguesa', ['Pan para hamburguesa', 'Hamburguesa Clásica'], 'Hamburguesa Clásica'],
      ['pollo', ['Arroz con pollo', 'Pollo asado entero con papas'], 'Pollo asado entero con papas'],
      ['clásica hamburguesa', ['Pan hamburguesa clásica', 'Hamburguesa clásica de la casa'], 'Hamburguesa clásica de la casa'],
    ])('«%s» en %j va primero «%s»', (said, names, expected) => {
      const ranked = products(said, names);
      expect(ranked[0].item.name).toBe(expected);
      expect(ranked).toHaveLength(names.length);
      expect(matchStatus(ranked)).toBe('doubtful');
    });

    it.each([
      ['poker', ['Cerveza Poker', 'Papas']],
      ['hamburguesa xl', ['Hamburguesa clásica', 'Combo hamburguesa XL']],
      ['agua sin gas', ['Agua con gas', 'Botella agua sin gas']],
      ['pan para hamburguesa', ['Pan para hamburguesa', 'Hamburguesa Clásica']],
    ])('«%s» en %j no cambia si ninguno que empieza así dice todo lo pedido', (said, names) => {
      expect(products(said, names)).toEqual(rank(said, names));
    });
  });

  describe('adiciones', () => {
    const pick = (said: string, names: string[]) => {
      const { option, review } = matchAddition(said, names.map((name, index) => ({ id: index + 1, name })));
      return [option?.name ?? null, review];
    };

    it.each([
      ['queso extra', ['Queso', 'Tocineta'], 'Queso'],
      ['queso extra', ['Adición de queso'], 'Adición de queso'],
      ['queso extra', ['Extra queso'], 'Extra queso'],
      ['queso extra', ['Queso', 'Extra queso'], 'Extra queso'],
      ['queso', ['Queso', 'Doble queso'], 'Queso'],
      ['doble queso', ['Queso', 'Doble queso'], 'Doble queso'],
      ['porción de papas', ['Papas'], 'Papas'],
      ['papas', ['Porción adicional de papas'], 'Porción adicional de papas'],
    ])('«%s» en %j elige «%s»', (said, names, expected) => {
      expect(pick(said, names)).toEqual([expected, false]);
    });

    it('«doble» no pierde la cantidad: cobra una y queda por revisar', () => {
      expect(pick('doble queso', ['Queso'])).toEqual(['Queso', true]);
      expect(pick('dos porciones de papas', ['Papas'])).toEqual(['Papas', true]);
    });

    it('no cobra el doble a quien pidió uno, ni elige entre dos parecidas', () => {
      expect(pick('queso', ['Doble queso'])).toEqual([null, true]);
      expect(pick('queso', ['Queso azul', 'Queso crema'])).toEqual([null, true]);
    });

    it('lo que la tienda no tiene no pide revisión y «sin queso» no es queso', () => {
      expect(pick('aguacate', ['Queso', 'Papas'])).toEqual([null, false]);
      expect(pick('queso', ['Sin queso'])[0]).toBeNull();
    });
  });

  it('una medida distinta no se confunde por parecido', () => {
    expect(matchScore('coca 400ml', 'Coca-Cola 400ml')).toBeGreaterThan(
      matchScore('coca 400ml', 'Coca-Cola 250ml'),
    );
    expect(matchScore('coca 1.5', 'Coca-Cola 1.5L')).toBeGreaterThan(
      matchScore('coca 1.5', 'Coca-Cola 2.5L'),
    );
  });

  it('lo que no existe queda sin opciones', () => {
    const ranked = rank('sushi', ['Hamburguesa', 'Agua']);
    expect(ranked).toEqual([]);
    expect(matchStatus(ranked)).toBe('not_found');
  });

  it('no elige sola una variante cuando dos empatan', () => {
    expect(clearWinner(rank('roja', ['Roja M', 'Roja L']))).toBeNull();
    expect(clearWinner(rank('roja m', ['Roja M', 'Roja L']))?.name).toBe('Roja M');
  });
});
