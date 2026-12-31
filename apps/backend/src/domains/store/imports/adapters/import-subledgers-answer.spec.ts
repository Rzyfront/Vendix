import { Prisma } from '@prisma/client';
import { mayReadBooks, viewerReadsBooks } from '../accounting/shared-books';
import { balanceBrings, balanceChanged, historyChanged, portfolioOverlapCard } from './accounting/receivables-opening.import-target';
import { openingLeftMessage } from './inventory-adjustments.import-target';
import { ANSWER_AGAIN, ASK_WHO_READS_BOOKS, withoutBookFigures } from './import-subledgers-answer';

/** u5-61 · sin permiso de ver los asientos, ni la pregunta ni los errores dicen montos de los libros (PERLA-ASIENTOS 8). */
describe('errores de la carga sin montos de los libros', () => {
  const D = (n: number) => new Prisma.Decimal(n);
  const overlap = (used: number, others: number) =>
    portfolioOverlapCard({ net: D(1_200), accounts: ['130505', '130510'] }, D(40), '130505', '2026-12-31', { account: 'Cuentas por cobrar' }, { used: D(used), others: D(others) }).message;
  // The texts come from the functions the load uses: with other words, the figures would show again.
  it.each([
    [openingLeftMessage(D(60), D(1_200.5)), 'no coincide con lo que revisaste'],
    [`${openingLeftMessage(D(60), D(1_200.5))}. ${ANSWER_AGAIN}`, 'no coincide con lo que revisaste'],
    [balanceChanged('60.00', D(40)), 'no coincide con lo que revisaste. No se cargó'],
    [balanceBrings(D(1_000_000)), 'no traían esta cartera y ahora sí la traen. No se cargó'],
    [historyChanged({ left: D(40), total: D(100) } as never), 'no coincide con lo que revisaste. Puede que otra'],
    [historyChanged({ left: D(0), total: D(100) } as never), 'no coincide con lo que revisaste. Puede que otra'],
    [overlap(0, 0), 'dejan saldo ahí. '],
    [overlap(50, 0), 'dejan saldo ahí. '],
    [overlap(50, 60), 'dejan saldo ahí. '],
  ])('%s', (message, said) => {
    const shown = withoutBookFigures(message);
    expect(message).toContain('$');
    expect(shown).not.toContain('$');
    expect(shown).toContain(said);
    expect(shown).toMatch(new RegExp(`[.?] ${ASK_WHO_READS_BOOKS}$`));
    // One thing to do, not two: they cannot answer it themselves.
    expect(shown).not.toMatch(/vuelve a cargar esta tabla|Corregir ahora/);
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
