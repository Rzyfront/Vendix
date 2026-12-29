import { archiveSearchesOf } from './archive-search';

/** Como dueño, escribo lo que tengo a mano (número, cliente, documento o fecha) sin decir cuál es. */
describe('Lo que se escribe en el buscador (u6-05, §18.5)', () => {
  const cases: [string, object[]][] = [
    ['', [{}]],
    ['   ', [{}]],
    ['  Laura   Gómez ', [{ name: 'Laura Gómez' }]],
    ['FV-1032', [{ number: 'FV-1032' }]],
    ['1032', [{ number: '1032' }]],
    ['52.123.456', [{ number: '52.123.456' }, { document: '52.123.456' }]],
    ['NIT 900.123.456-7', [{ number: 'NIT 900.123.456-7' }, { document: 'NIT 900.123.456-7' }, { name: 'NIT 900.123.456-7' }]],
    ['Tienda 24', [{ number: 'Tienda 24' }, { name: 'Tienda 24' }]],
    ['15/04/2023', [{ date_from: '2023-04-15', date_to: '2023-04-15' }]],
    ['5-4-2023', [{ date_from: '2023-04-05', date_to: '2023-04-05' }]],
    ['2023-04-15', [{ date_from: '2023-04-15', date_to: '2023-04-15' }]],
    ['2023', [{ number: '2023' }, { date_from: '2023-01-01', date_to: '2023-12-31' }]],
  ];
  for (const [typed, expected] of cases) {
    it(`«${typed}»`, () => expect(archiveSearchesOf(typed)).toEqual(expected));
  }

  it('una fecha que no existe no se busca como fecha', () => {
    expect(archiveSearchesOf('31/02/2023')).toEqual([{ number: '31/02/2023' }, { document: '31/02/2023' }]);
  });

  it('nada pasa del largo que el servidor acepta', () => {
    expect(archiveSearchesOf('a'.repeat(200))).toEqual([{ name: 'a'.repeat(120) }]);
    expect(archiveSearchesOf(`1${'a'.repeat(200)}`)).toEqual([{ name: `1${'a'.repeat(119)}` }]);
  });
});
