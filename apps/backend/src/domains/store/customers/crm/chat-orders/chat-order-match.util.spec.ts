import {
  clearWinner,
  matchScore,
  matchStatus,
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
