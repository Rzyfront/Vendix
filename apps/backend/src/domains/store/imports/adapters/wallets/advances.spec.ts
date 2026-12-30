import { Prisma } from '@prisma/client';
import { ADVANCES_KIND, importDecisionKey, isTypedAdvancesChoice } from '../../staging/staging.types';
import { advancesCards, advancesColumn, advancesWithoutEntryText, includesLayaway, includesWallets, type AdvancesBooks, type AdvancesPart } from './advances';

/**
 * u6-09 · «¿Tu balance ya incluye los anticipos de clientes?»
 * (odd/tasks/importador-universal.md §18.6.1, PERLA-O6 c).
 */

const D = (n: number) => new Prisma.Decimal(n);
const DAY = '2026-12-31';
const part = (source: AdvancesPart['source'], amount: number, code = 'A', already?: number): AdvancesPart => ({
  source, account: { code, name: 'Anticipos' }, amount: D(amount), ...(already === undefined ? {} : { already: D(already) }),
});
const books = (net: number, extra: Partial<AdvancesBooks> = {}): AdvancesBooks => ({ net: D(net), opening_dates: [DAY], history: false, ...extra });
const both = [part('wallets', 50_000), part('layaway', 120_000)];
const ask = (parts: AdvancesPart[], net: number, extra?: Partial<AdvancesBooks>) => advancesCards(parts, new Map([['A', books(net, extra)]]), DAY)[0];
const values = (card: ReturnType<typeof ask>) => card.options.map((o) => o.value);

describe('u6-09 · tarjeta de anticipos', () => {
  it.each([
    [170_000, 'both', {}],
    [50_000, 'wallets', { both: 120_000, layaway: 70_000 }],
    [120_000, 'layaway', { both: 50_000 }],
    [100_000, null, { both: 70_000, layaway: 20_000 }],
    [200_000, null, {}],
  ])('balance de %d frente a 50.000 y 120.000: recomendada %s', (net, suggested, missing) => {
    const card = ask(both, net);
    expect(values(card)).toEqual(['both', 'wallets', 'layaway', 'none']);
    expect([card.suggested, card.details.missing]).toEqual([suggested, missing]);
    expect(card.details).toMatchObject({ account_code: 'A', balance: net, wallets: 50_000, layaway: 120_000, total: 170_000, difference: net - 170_000 });
  });

  it.each([0, -30_000])('balance de %d en esa cuenta: no se ofrece «incluido» y dice dónde corregir la cuenta', (net) => {
    const card = ask(both, net);
    expect([values(card), card.suggested]).toEqual([['none'], null]);
    expect(card.options[0].description).toContain('Mapeo de cuentas');
  });

  it('u6-39 · los planes que empezaron después del corte: la tarjeta compara solo lo que entraría y dice cuánto queda fuera', () => {
    const late: AdvancesPart = { ...part('layaway', 170_000), included: D(120_000), late: D(50_000) };
    const card = ask([late], 120_000);
    // The table under the question adds up with what is recommended.
    expect([card.suggested, card.details.layaway, card.details.total, card.details.difference, card.details.layaway_left_out]).toEqual(['layaway', 120_000, 120_000, 0, 50_000]);
    expect(card.details.message).toContain('$170.000 en planes separe');
    expect(card.options.find((o) => o.value === 'layaway')!.description).toContain('No se cargan $50.000');
    expect(card.options.find((o) => o.value === 'none')!.description).toContain('$290.000');
    // Nothing would load with «Sí»: it is not offered.
    expect(ask([{ ...late, included: D(0), late: D(170_000) }], 120_000).options.map((o) => o.value)).toEqual(['none']);
    expect(ask([part('layaway', 170_000)], 120_000).details.layaway_left_out).toBe(0);
  });

  it.each([[0], [-30_000], [120_000]])('u6-39 · solo se ofrece «No» (balance %d): la tabla suma todo lo que entra, también lo posterior al corte', (net) => {
    const late = net > 0 ? 170_000 : 50_000;
    const card = ask([{ ...part('layaway', 170_000), included: D(170_000 - late), late: D(late) }], net);
    expect(values(card)).toEqual(['none']);
    expect(card.details).toMatchObject({ layaway: 170_000, total: 170_000, difference: net - 170_000, layaway_left_out: 0 });
    // One unit for two plans: there is no «Sí» to speak of.
    expect(ask([{ ...part('layaway', 50_000), included: D(30_000), late: D(50_000) }], 0).details.message).not.toContain('con «Sí»');
  });

  it('u6-39 · «solo los saldos a favor» dice que los planes posteriores al corte también entran con asiento', () => {
    const card = ask([part('wallets', 60_000), { ...part('layaway', 170_000), included: D(120_000), late: D(50_000) }], 60_000);
    const says = (value: string) => card.options.find((o) => o.value === value)!.description;
    expect(says('wallets')).toContain('Los planes separe entran con su asiento, también los que empezaron después del corte ($50.000)');
    expect(says('both')).not.toContain('Los planes separe entran con su asiento');
    expect(ask(both, 50_000).options[1].description).not.toContain('después del corte');
  });

  // One unit: the plan of after the cut-off takes it, and without that plan another one loads.
  it.each([[30_000], [120_000]])('u6-39 · el plan posterior al corte ($50.000) le quita la unidad a otro de $%d: dice los dos valores', (other) => {
    const card = ask([{ ...part('layaway', 50_000), included: D(other), late: D(50_000) }], other);
    expect([card.suggested, card.details.layaway, card.details.difference, card.details.layaway_left_out]).toEqual(['layaway', other, 0, 50_000]);
    expect(card.options[0].description).toContain('No se cargan $50.000');
    expect(card.details.message).toContain(`con «Sí» entran $${other / 1000}.000 de otros planes separe`);
    expect(card.options.find((o) => o.value === 'none')!.description).toContain(`$${(other + 50_000) / 1000}.000`);
  });

  it('dos opciones que coinciden a la vez: ninguna recomendada', () => {
    expect(ask([part('wallets', 60), part('layaway', 60)], 60).suggested).toBeNull();
  });

  it('declarar más de lo que trae el balance dice cuánto falta y pide confirmación escrita; lo demás no', () => {
    const card = ask(both, 100_000);
    expect(card.options[0].description).toContain('Faltan $70.000');
    expect(card.options[1].description).toContain('Sobran $50.000');
    expect(values(card).map((v) => isTypedAdvancesChoice(v, card.details))).toEqual([true, false, true, false]);
    expect(isTypedAdvancesChoice('both', null)).toBe(false);
  });

  it('lo que otras importaciones cargaron sin asiento queda en la tarjeta, y si cambia se pregunta otra vez', () => {
    const seen = (elsewhere: number) => ask([{ ...part('wallets', 50_000, 'A', 30_000), elsewhere: D(elsewhere) }], 100_000);
    expect([seen(30_000).details.loaded_elsewhere, ask(both, 100_000).details.loaded_elsewhere]).toEqual([30_000, 0]);
    expect(seen(30_000).subject).not.toBe(seen(20_000).subject);
  });

  it('las llaves en dos cuentas: dos tarjetas con su propia llave; en una, una sola', () => {
    const cards = advancesCards([part('wallets', 50_000, 'A'), part('layaway', 120_000, 'B')], new Map([['A', books(50_000)], ['B', books(0)]]), DAY);
    expect(cards.map((c) => [c.column, c.suggested])).toEqual([['account:A', 'wallets'], ['account:B', null]]);
    expect(new Set(cards.map((c) => importDecisionKey(ADVANCES_KIND, c.column))).size).toBe(2);
    expect(importDecisionKey(ADVANCES_KIND, advancesColumn('A'))).toBe('opening_includes_advances:account:A');
    expect(advancesCards(both, new Map([['A', books(1)]]), DAY)).toHaveLength(1);
  });

  it('sin balance ni históricos en la cuenta, o sin nada que cargar, no pregunta', () => {
    expect(advancesCards(both, new Map(), DAY)).toEqual([]);
    expect(advancesCards([part('wallets', 0)], new Map([['A', books(100)]]), DAY)).toEqual([]);
  });

  it('lo que ya cargó antes sin asiento toma su parte del balance', () => {
    const card = ask([part('wallets', 20_000, 'A', 50_000)], 50_000);
    expect(card.details).toMatchObject({ wallets: 70_000, missing: { wallets: 20_000 } });
    expect([card.suggested, card.details.message.includes('$50.000 ya los cargaste sin asiento')]).toEqual([null, true]);
  });

  it('dice si lo traen los históricos y avisa cuando el balance es de otra fecha', () => {
    expect(ask(both, 170_000, { opening_dates: [], history: true }).details.message).toContain('Tus asientos históricos traen $170.000');
    expect(ask(both, 170_000, { opening_dates: ['2026-11-30'] }).details.message).toContain('Ojo: tu balance es del');
  });

  it('otra cifra es otra pregunta: la respuesta anterior no vale', () => {
    expect(ask(both, 170_000).subject).not.toBe(ask(both, 170_001).subject);
    expect(ask(both, 170_000).subject).toBe(ask(both, 170_000).subject);
  });

  it('qué respuestas dicen que los saldos a favor ya están', () => {
    expect([undefined, 'none', 'layaway', 'wallets', 'both'].map(includesWallets)).toEqual([false, false, false, true, true]);
    expect([undefined, 'none', 'layaway', 'wallets', 'both'].map(includesLayaway)).toEqual([false, false, true, false, true]);
  });

  it('el servicio de tarjetas conoce la suya aunque el adaptador se cargue primero', () => {
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require('./advances');
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { IMPORT_RUN_CARD_KINDS } = require('../../staging/import-staging-decisions.service') as { IMPORT_RUN_CARD_KINDS: readonly string[] };
      expect(IMPORT_RUN_CARD_KINDS).toEqual(['opening_includes_subledgers', 'opening_includes_advances', 'opening_includes_expenses']);
    });
  });

  it('el valor sin asiento solo lo ve quien puede abrir los asientos', () => {
    expect(advancesWithoutEntryText({ count: 3, plans: 0, amount: D(70_000) })).toBe('3 saldos a favor de clientes se cargaron sin asiento, por $70.000,');
    expect(advancesWithoutEntryText({ count: 1, plans: 0, amount: D(70_000) }, false)).toBe('1 saldo a favor de un cliente se cargó sin asiento');
  });

  it('con planes separe (u6-10) los nombra, y lo que otra importación ya cargó cuenta aunque esta solo traiga saldos', () => {
    expect(advancesWithoutEntryText({ count: 3, plans: 1, amount: D(170_000) })).toBe('2 saldos a favor de clientes y 1 plan separe se cargaron sin asiento, por $170.000,');
    expect(advancesWithoutEntryText({ count: 1, plans: 1, amount: D(120_000) }, false)).toBe('1 plan separe se cargó sin asiento');
    const card = ask([part('wallets', 50_000), part('layaway', 0, 'A', 120_000)], 170_000);
    expect([card.suggested, card.details.layaway]).toEqual(['both', 120_000]);
    expect(card.options.at(-1)!.description).toContain('Cada anticipo entra con su asiento');
  });
});
