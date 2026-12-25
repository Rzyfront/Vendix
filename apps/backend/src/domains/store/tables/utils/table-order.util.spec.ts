import { groupTablesByZone, sortTables } from './table-order.util';

/**
 * QUI-1386 — como mesero, quiero ver las mesas en orden de número (o en el que
 * guardó el equipo) para encontrarlas rápido.
 */
describe('orden de las mesas (QUI-1386)', () => {
  const make = (names: string[], saved: Record<string, number> = {}, zone: string | null = null) =>
    names.map((name, i) => ({ id: i + 1, name, zone, sort_order: saved[name] ?? null }));
  const names = (rows: Array<{ name: string }>) => rows.map((row) => row.name);
  const savedAs = (order: string[], extra: string[]) =>
    names(sortTables(make([...order, ...extra].reverse(), Object.fromEntries(order.map((n, i) => [n, i + 1])))));

  it('50 mesas leídas como texto salen de Mesa 1 a Mesa 50', () => {
    const expected = Array.from({ length: 50 }, (_, i) => `Mesa ${i + 1}`);
    expect(names(sortTables(make([...expected].sort())))).toEqual(expected);
  });

  it.each([
    ['con letras', ['A10', 'B1', 'A2', 'A1'], ['A1', 'A2', 'A10', 'B1']],
    ['con ceros', ['Mesa 10', 'Mesa 05', 'Mesa 4'], ['Mesa 4', 'Mesa 05', 'Mesa 10']],
    ['sin número', ['Terraza', 'Mesa VIP', 'Mesa 2', 'Barra'], ['Barra', 'Mesa 2', 'Mesa VIP', 'Terraza']],
    ['con separadores distintos', ['Mesa-10', 'mesa3', 'Mesa  2', 'Mesa 1'], ['Mesa 1', 'Mesa  2', 'mesa3', 'Mesa-10']],
    ['con letra después del número', ['Mesa 10', 'Mesa 2B', 'Mesa 2'], ['Mesa 2', 'Mesa 2B', 'Mesa 10']],
  ])('nombres %s', (_case, input, expected) => {
    expect(names(sortTables(make(input)))).toEqual(expected);
  });

  it('agrupa por zona, también por número, y deja «sin zona» al final', () => {
    const rows = [
      { id: 1, name: 'Mesa 1', zone: null },
      { id: 2, name: 'Mesa 2', zone: 'Piso 10' },
      { id: 3, name: 'Mesa 3', zone: 'Piso 2 ' },
      { id: 4, name: 'Mesa 4', zone: '' },
      { id: 5, name: 'Mesa 1', zone: 'Piso 2' },
    ];
    expect(groupTablesByZone(rows).map((g) => [g.zone, g.tables.map((t) => t.id)])).toEqual([
      ['Piso 2', [5, 3]],
      ['Piso 10', [2]],
      [null, [1, 4]],
    ]);
  });

  it('el orden guardado manda sobre el número', () => {
    expect(savedAs(['Mesa 3', 'Mesa 1', 'Mesa 2'], [])).toEqual(['Mesa 3', 'Mesa 1', 'Mesa 2']);
  });

  it.each([
    ['al final si es la mayor', ['Mesa 3', 'Mesa 1', 'Mesa 2'], ['Mesa 10', 'Mesa 4'], ['Mesa 3', 'Mesa 1', 'Mesa 2', 'Mesa 4', 'Mesa 10']],
    ['en su hueco', ['VIP', 'Mesa 1', 'Mesa 3'], ['Mesa 2'], ['VIP', 'Mesa 1', 'Mesa 2', 'Mesa 3']],
    ['junto a las suyas', ['Mesa 1', 'Mesa 2', 'VIP'], ['Mesa 3'], ['Mesa 1', 'Mesa 2', 'Mesa 3', 'VIP']],
    ['antes de la primera de las suyas', ['VIP', 'Mesa 2', 'Mesa 3'], ['Mesa 1'], ['VIP', 'Mesa 1', 'Mesa 2', 'Mesa 3']],
    ['aunque una mayor esté de primera', ['Mesa 10', 'Mesa 1', 'Mesa 2'], ['Mesa 3'], ['Mesa 10', 'Mesa 1', 'Mesa 2', 'Mesa 3']],
    ['sin mesas de su nombre', ['Mesa 2', 'Mesa 1'], ['Terraza'], ['Mesa 2', 'Mesa 1', 'Terraza']],
  ])('una mesa nueva entra %s sin mover las guardadas', (_case, order, extra, expected) => {
    expect(savedAs(order, extra)).toEqual(expected);
  });
});
