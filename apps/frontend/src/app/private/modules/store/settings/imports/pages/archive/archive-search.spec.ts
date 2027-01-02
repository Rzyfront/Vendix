import { archiveSearchWithin, archiveSearchesOf, isArchiveDocument } from './archive-search';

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
    ['D1', [{ number: 'D1' }, { name: 'D1' }]],
    ['3M', [{ number: '3M' }, { name: '3M' }]],
    ['marzo 2024', [{ date_from: '2024-03-01', date_to: '2024-03-31' }, { number: 'marzo 2024' }, { name: 'marzo 2024' }]],
    ['03/2024', [{ date_from: '2024-03-01', date_to: '2024-03-31' }, { number: '03/2024' }, { document: '03/2024' }]],
    ['2024-02', [{ date_from: '2024-02-01', date_to: '2024-02-29' }, { number: '2024-02' }, { document: '2024-02' }]],
    ['15/04/2023', [{ date_from: '2023-04-15', date_to: '2023-04-15' }]],
    ['5-4-2023', [{ date_from: '2023-04-05', date_to: '2023-04-05' }]],
    ['15/04/23', [{ date_from: '2023-04-15', date_to: '2023-04-15' }]],
    ['2023-04-15', [{ date_from: '2023-04-15', date_to: '2023-04-15' }]],
    ['2023', [{ number: '2023' }, { date_from: '2023-01-01', date_to: '2023-12-31' }]],
  ];
  for (const [typed, expected] of cases) {
    it(`«${typed}»`, () => expect(archiveSearchesOf(typed)).toEqual(expected));
  }

  it('una fecha que no existe no se busca como fecha', () => {
    expect(archiveSearchesOf('31/02/2023')).toEqual([{ number: '31/02/2023' }, { document: '31/02/2023' }]);
  });

  it('un documento se reconoce con o sin su tipo; un número con letras no lo es (u6-16)', () => {
    for (const typed of ['52.123.456', '900123456-7', 'NIT 900.123.456-7', 'C.C. 52123456', 'cc52123456', 'Cédula: 52 123 456', 'Cédula 52123456', 'Cédula de ciudadanía No. 52123456', 'Documento 52123456']) {
      expect(isArchiveDocument(typed)).withContext(typed).toBeTrue();
    }
    for (const typed of ['FV-10482', '1032', 'Tienda 24', 'Laura', '', '31/02/2023']) expect(isArchiveDocument(typed)).withContext(typed).toBeFalse();
  });

  it('la fecha escrita y la de «Filtrar» se cruzan, nunca se reemplazan (u6-16)', () => {
    const year = { date_from: '2023-01-01', date_to: '2023-12-31' };
    expect(archiveSearchWithin({ total_min: 5 }, year)).toEqual({ total_min: 5, ...year });
    expect(archiveSearchWithin({ date_from: '2023-06-01', date_to: '2024-03-31' }, year)).toEqual({ date_from: '2023-06-01', date_to: '2023-12-31' });
    expect(archiveSearchWithin({ date_from: '2022-01-01' }, year)).toEqual(year);
    expect(archiveSearchWithin({ date_from: '2024-01-01', date_to: '2024-12-31' }, year)).toBeNull();
    expect(archiveSearchWithin({ date_to: '2022-12-31' }, year)).toBeNull();
    expect(archiveSearchWithin({ date_from: '2024-01-01' }, { name: 'Laura' })).toEqual({ date_from: '2024-01-01', name: 'Laura' });
  });

  it('nada pasa del largo que el servidor acepta', () => {
    expect(archiveSearchesOf('a'.repeat(200))).toEqual([{ name: 'a'.repeat(120) }]);
    expect(archiveSearchesOf(`1${'a'.repeat(200)}`)).toEqual([{ name: `1${'a'.repeat(119)}` }]);
  });
});
