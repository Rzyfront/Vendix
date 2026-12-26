import { normalizeText } from '../../../../../../shared/utils/highlight-parts';
import { type FloorSearchItem, searchFloorTables, searchPersonOf } from './table-search.util';

const item = (id: number, name: string, patch: Partial<FloorSearchItem> & { zone?: string } = {}): FloorSearchItem => {
  const { zone, ...rest } = patch;
  return {
    id, name, tone: 'occupied', status: 'En cocina', customer: null, waiter: null, due: null,
    haystack: normalizeText([name, zone, rest.waiter, rest.customer].filter(Boolean).join(' ')),
    ...rest,
  };
};
const mesas = (...numbers: number[]) => numbers.map((n) => item(n, `Mesa ${n}`));
const names = (items: FloorSearchItem[], term: string) => searchFloorTables(items, term).hits.map((hit) => hit.name);

describe('table-search.util (QUI-1390)', () => {
  it('el número exacto va de primero y es la mesa a la que va el mapa', () => {
    const tables = mesas(120, 112, 12, 21, 11, 10, 1);
    expect(names(tables, '12')).toEqual(['Mesa 12', 'Mesa 120', 'Mesa 112']);
    expect(searchFloorTables(tables, '12').match?.id).toBe(12);
    expect(names(tables, '1').slice(0, 4)).toEqual(['Mesa 1', 'Mesa 10', 'Mesa 11', 'Mesa 12']);
    expect(searchFloorTables(tables, '1').match?.id).toBe(1);
    expect(searchFloorTables(tables, 'mesa 1').match?.id).toBe(1);
    expect(searchFloorTables(tables, 'MESA12').match?.id).toBe(12);
    expect(searchFloorTables(tables, '#12').match?.id).toBe(12);
    expect(searchFloorTables(tables, 'Mesa #12').match?.id).toBe(12);
  });

  it('«12» también es la «Mesa 012», no la «12B» ni la «1-12»', () => {
    const tables = [item(1, 'Mesa 12B'), item(2, 'Mesa 1-12'), item(3, 'Mesa-012')];
    expect(searchFloorTables(tables, '12').match?.id).toBe(3);
    expect(searchFloorTables(tables.slice(0, 2), '12').match).toBeNull();
  });

  it('con dos mesas del mismo número elige la persona; el nombre completo decide', () => {
    const tables = [item(1, 'Mesa 5'), item(2, 'Barra 5')];
    expect(searchFloorTables(tables, '5')).toEqual(jasmine.objectContaining({ match: null }));
    expect(names(tables, '5').length).toBe(2);
    expect(searchFloorTables(tables, 'barra 5').match?.id).toBe(2);
  });

  it('zona y número van directo a esa mesa; una zona con número no se confunde con una mesa', () => {
    const tables = [
      item(15, 'Mesa 15', { zone: 'Terraza' }),
      item(5, 'Mesa 5', { zone: 'Terraza' }),
      item(6, 'Mesa 5', { zone: 'Salón' }),
    ];
    expect(searchFloorTables(tables, 'terraza 5').match?.id).toBe(5);
    expect(searchFloorTables(tables, 'terraza 5').hits.map((hit) => hit.id)).toEqual([5, 15]);
    const floors = [
      item(1, 'Mesa 2', { zone: 'Piso 1' }),
      item(2, 'Mesa 2B', { zone: 'Piso 2' }),
      item(3, 'Mesa 7', { zone: 'Piso 2' }),
    ];
    expect(searchFloorTables(floors, 'piso 2').match).toBeNull();
  });

  it('busca por cliente, mesero y zona sin tildes ni mayúsculas, en orden de número', () => {
    const tables = [
      item(10, 'Mesa 10', { waiter: 'Ana Rojas', zone: 'Terraza' }),
      item(2, 'Mesa 2', { waiter: 'Ana Rojas', customer: 'Sofía' }),
      item(3, 'Mesa 3', { waiter: 'Luis', zone: 'Salón' }),
    ];
    expect(names(tables, 'ANA')).toEqual(['Mesa 2', 'Mesa 10']);
    expect(searchFloorTables(tables, 'ana').match).toBeNull();
    expect(searchFloorTables(tables, 'sofia').match?.id).toBe(2);
    expect(searchFloorTables(tables, 'salon').match?.id).toBe(3);
    expect(searchFloorTables(tables, 'pedro')).toEqual({ hits: [], match: null });
    expect(searchFloorTables(tables, '  ')).toEqual({ hits: [], match: null });
  });

  it('muestra al mesero cuando se buscó por él; si no, al cliente', () => {
    const table = item(4, 'Mesa 4', { waiter: 'Ana', customer: 'Carlos Peña' });
    expect(searchPersonOf(table, 'ana')).toBe('mesero Ana');
    expect(searchPersonOf(table, 'Mesero Ana')).toBe('mesero Ana');
    expect(searchPersonOf(table, 'peña')).toBe('Carlos Peña');
    expect(searchPersonOf(table, '4')).toBe('Carlos Peña');
  });
});
