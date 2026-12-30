import { mayReadBooks, viewerReadsBooks } from '../accounting/shared-books';
import { ASK_WHO_READS_BOOKS, withoutBookFigures } from './import-subledgers-answer';

/** u5-61 · sin permiso de ver los asientos, ni la pregunta ni los errores dicen montos de los libros (PERLA-ASIENTOS 8). */
describe('errores de la carga sin montos de los libros', () => {
  it.each([
    ['Dijiste que tus saldos contables ya incluyen este inventario, pero ahora traen $1.200,50 para él y no los $60 que revisaste. Vuelve a intentar', 'no coincide con lo que revisaste. Vuelve a intentar'],
    ['Dijiste que tus saldos contables ya incluyen esta cartera, pero ahora traen $40 para ella y no los $60 que revisaste. No se cargó', 'no coincide con lo que revisaste. No se cargó'],
    ['Cuando revisaste, tus saldos iniciales no traían esta cartera y ahora traen $1.000.000. No se cargó', 'no traían esta cartera y ahora sí la traen. No se cargó'],
    ['pero las cifras ya no son las que revisaste: tus asientos dejan $40 y la cartera que esta importación carga sin asiento suma $100. Puede que otra', 'no coincide con lo que revisaste. Puede que otra'],
    ['pero las cifras ya no son las que revisaste: a tus asientos ya no les queda saldo libre y la cartera que esta importación carga sin asiento suma $100. Puede que otra', 'no coincide con lo que revisaste. Puede que otra'],
  ])('%s', (message, said) => {
    const shown = withoutBookFigures(message);
    expect(shown).not.toMatch(/\$|\d/);
    expect(shown).toContain(said);
    expect(shown.endsWith(`. ${ASK_WHO_READS_BOOKS}`)).toBe(true);
    // Said once, although it goes through the load and through the screen.
    expect(withoutBookFigures(shown)).toBe(shown);
  });

  it('uno que no habla de los libros queda igual', () => {
    expect(withoutBookFigures('El precio $500 no es válido')).toBe('El precio $500 no es válido');
  });
});

describe('quién ve los libros de una pregunta', () => {
  const STORE = 'store:accounting:journal_entries:read';
  const ORG = 'organization:accounting:journal_entries:read';
  it.each([
    ['sin permiso', [], false, [1], false],
    ['su tienda', [STORE], false, [1], true],
    ['otra tienda', [STORE], false, [1, 2], false],
    ['la bodega central', [STORE], false, [null], false],
    ['contabilidad compartida', [STORE], true, [1], false],
    ['contabilidad compartida, con los dos', [STORE, ORG], true, [1, 2], true],
    ['solo el de la organización', [ORG], true, [1], false],
  ] as const)('%s', async (_name, granted, shared, stores, may) => {
    expect(mayReadBooks(granted, shared, 1, stores)).toBe(may);
    const scope = { getFiscalScope: async () => (shared ? 'ORGANIZATION' : 'STORE') } as never;
    expect(await viewerReadsBooks({ permissions: granted }, { organization_id: 9, store_id: 1 }, scope, stores)).toBe(may);
  });

  it('sin saber de quién son los libros, el de la tienda no alcanza; el administrador de Vendix sí', async () => {
    const tenant = { organization_id: 9, store_id: 1 };
    expect(await viewerReadsBooks({ permissions: [STORE] }, tenant, undefined)).toBe(false);
    expect(await viewerReadsBooks({ is_super_admin: true }, tenant, undefined, [2])).toBe(true);
  });
});
