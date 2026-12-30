import { Prisma } from '@prisma/client';
import { importTargetEnabled, type ImportStagingRow } from '../../contracts/imports-contract';
import { isTypedSubledgersYes } from '../import-subledgers-answer';
import { subledgersCardOf, type SubledgersFigures } from './subledgers-card';
import { NOT_IN_FILE, attributeRecorded, isBelow, type RecordedAmount } from './double-count.rule';
import { OpeningBalancesImportTarget } from './opening-balances.import-target';
import {
  OPENING_SIDE_ISSUE,
  OPENING_VALUES,
  PLUG_DESCRIPTION,
  doubleCountColumn,
  planOpeningBalance,
  type OpeningAccount,
  type OpeningCard,
  type OpeningPlan,
  type OpeningPlanInput,
} from './opening-balances.plan';
import { PAYABLES_OPENING_FIELDS } from './payables-opening.import-target';
import { recordTriggerEvent } from '../../../workflows/engine/workflow-trigger.outbox';
import { isTypedPortfolioChoice } from '../../accounting/portfolio-overlap';
import { partyTaxId } from './accounting-table-reader';
import { RECEIVABLES_OPENING_FIELDS, groupedEvents, planPortfolio, portfolioOverlapCard, type PortfolioParty, type PortfolioPlanInput } from './receivables-opening.import-target';

/**
 * u3-12 · cartera de apertura y doble conteo, sin base de datos
 * (odd/tasks/importador-universal.md §5.3.4, §6.4; D17).
 *
 * Como contador, si ya cargué mi inventario o mi cartera con sus asientos,
 * quiero que el balance que subo después no los cuente dos veces; y como
 * dueño, subir lo que me deben y lo que debo sin crear clientes repetidos.
 *
 * Pasos en pantalla: Importador → subir el balance → tarjeta «Ya registraste
 * inventario…» → «Descontar lo ya registrado» → «Cargar».
 */

const D = (value: Prisma.Decimal.Value) => new Prisma.Decimal(value);
const M = 1_000_000;
const CUTOFF = { date: '2026-12-31', period_id: 7, create: null, error: null, card: null };
type Data = Record<string, unknown>;

const rows = (data: Data[]): ImportStagingRow[] =>
  data.map((d, i) => ({ id: i + 1, table_id: '1', row_ref: `1:s1:${i + 1}`, row_number: i + 1, data: d, action: 'create', status: 'valid', issues: [] }) as unknown as ImportStagingRow);

const account = (code: string, extra: Partial<OpeningAccount> = {}): OpeningAccount => ({
  id: Number(code),
  code,
  name: `Cuenta ${code}`,
  account_type: { 1: 'asset', 2: 'liability', 3: 'equity' }[code[0]] as string,
  nature: code[0] === '1' ? 'debit' : 'credit',
  accepts_entries: code.length >= 6,
  is_active: true,
  ...extra,
});
const CODES = ['1435', '143505', '143510', '3105', '310505', '3705', '370505', '1305', '130505', '1355', '135515', '1380', '138005', '2205', '220505', '2210', '221005', '110505'];

const dc = (account_code: string, debit: unknown, credit: unknown = null, extra: Data = {}): Data => ({ account_code, debit, credit, ...extra });
const recorded = (account_code: string, net: number, extra: Partial<RecordedAmount> = {}): RecordedAmount => ({
  account_code,
  account_name: `Cuenta ${account_code}`,
  source: 'stock',
  third_party_tax_id: null,
  third_party_name: null,
  net: D(net),
  ...extra,
});
const plan = (data: Data[], extra: Partial<OpeningPlanInput> = {}): OpeningPlan =>
  planOpeningBalance({
    rows: rows(data),
    accounts: new Map(CODES.map((c) => [c, account(c)])),
    decisions: {},
    cutoff: CUTOFF,
    equity: { account: { code: '370505', name: 'Cuenta 370505' }, configured_code: '370505' },
    openings: [],
    overlap_count: 0,
    repeated_table: false,
    accounting_excluded: false,
    not_ready: [],
    has: { stock: true, receivables: true, payables: true },
    ...extra,
  });
const lines = (p: OpeningPlan) => p.lines.map((l) => [l.account_code, l.debit.toNumber(), l.credit.toNumber()]);
const doubles = (p: OpeningPlan): OpeningCard[] => p.cards.filter((c) => c.kind === 'opening_double_count');
const messages = (p: OpeningPlan) => [...p.rows.values()].map((r) => r.issues.filter((i) => i.code !== OPENING_SIDE_ISSUE).map((i) => i.message));
const DOUBLE = 'opening_double_count';
const SIDES = `${DOUBLE}:sides`;
const answerSides = (data: Data[], extra: Partial<OpeningPlanInput>): Record<string, string> => {
  const sides = plan(data, extra).cards.find((c) => c.column === 'sides');
  return { ...(extra.decisions as Record<string, string>), ...(sides ? { [SIDES]: sides.options[0].value } : {}) };
};

describe('u3-12 · doble conteo del balance que llega después (§6.4)', () => {
  const STOCK = [recorded('1435', 120 * M), recorded('3105', -120 * M)];
  const BALANCE = [dc('143505', 120 * M), dc('310505', null, 100 * M), dc('370505', null, 20 * M)];

  it('sin asientos previos no pregunta nada', () => {
    expect(doubles(plan(BALANCE))).toEqual([]);
  });

  it('stock en 1435/3105 y el balance en 143505/310505/370505: pregunta y no deja cargar sin responder', () => {
    const p = plan(BALANCE, { recorded: STOCK });
    expect(p.pending).toMatchObject({ kind: DOUBLE, message: 'Ya registraste inventario con asiento: el balance completo los contaría dos veces' });
    expect(p.pending?.options.map((o) => o.value)).toEqual([OPENING_VALUES.discount, OPENING_VALUES.load_anyway]);
    expect(p.pending?.options[0].description).toContain('1435 → 143505: archivo 120.000.000 db · ya registrado 120.000.000 db → se excluye');
  });

  it('«Descontar»: queda DR 310505 20 / CR 370505 20, y el libro termina como dice el archivo', () => {
    const extra = { recorded: STOCK, decisions: { [DOUBLE]: OPENING_VALUES.discount } };
    const open = plan(BALANCE, extra);
    expect(open.pending).toMatchObject({ column: 'sides', message: 'Ya registraste más de lo que trae el balance: 310505 carga 20.000.000 al débito' });
    const p = plan(BALANCE, { ...extra, decisions: answerSides(BALANCE, extra) });
    expect([p.pending, p.table_errors]).toEqual([null, []]);
    expect(lines(p)).toEqual([['310505', 20 * M, 0], ['370505', 0, 20 * M]]);
    expect([...p.rows.values()].map((r) => r.action)).toEqual(['skip', 'create', 'create']);
    expect(messages(p)[0]).toEqual([expect.stringContaining('Ya está registrado')]);
    // Every subtree ends with the figure of the file.
    const total = (prefix: string) =>
      STOCK.filter((r) => r.account_code.startsWith(prefix)).reduce((sum, r) => sum.plus(r.net), D(0))
        .plus(p.lines.filter((l) => l.account_code.startsWith(prefix)).reduce((sum, l) => sum.plus(l.debit).minus(l.credit), D(0))).toNumber();
    expect([total('1435'), total('3105'), total('3705')]).toEqual([120 * M, -100 * M, -20 * M]);
  });

  it('«Cargar igual»: carga el archivo entero', () => {
    const p = plan(BALANCE, { recorded: STOCK, decisions: { [DOUBLE]: OPENING_VALUES.load_anyway } });
    expect(p.pending).toBeNull();
    expect(lines(p)).toEqual([['143505', 120 * M, 0], ['310505', 0, 100 * M], ['370505', 0, 20 * M]]);
  });

  it('varias subcuentas del archivo bajo 1435: pregunta en cuál está y no escribe nada sin la respuesta', () => {
    const file = [dc('143505', 80 * M), dc('143510', 40 * M), dc('310505', null, 120 * M)];
    const base = { recorded: STOCK, decisions: { [DOUBLE]: OPENING_VALUES.discount } };
    const open = plan(file, base);
    const card = open.pending!;
    expect(card.column).toBe(doubleCountColumn('1435'));
    expect(card.message).toContain('¿En qué subcuenta del archivo está esto?');
    expect(card.options.map((o) => o.value)).toEqual(['143505', '143510', NOT_IN_FILE]);
    // The difference is only of the missing answer: nobody is asked to square it.
    expect(open.cards.map((c) => c.kind)).not.toContain('opening_plug');
    expect(open.table_errors).toEqual([]);

    const extra = { ...base, decisions: { ...base.decisions, [`${DOUBLE}:${doubleCountColumn('1435')}`]: '143505' } };
    expect(plan(file, extra).pending?.message).toBe('Ya registraste más de lo que trae el balance: 143505 carga 40.000.000 al crédito');
    const p = plan(file, { ...extra, decisions: answerSides(file, extra) });
    expect([p.pending, p.table_errors]).toEqual([null, []]);
    expect(lines(p)).toEqual([['143505', 0, 40 * M], ['143510', 40 * M, 0]]);
  });

  it('otro valor en el lado contrario vuelve a preguntar', () => {
    const extra = { recorded: STOCK, decisions: { [DOUBLE]: OPENING_VALUES.discount } };
    const decisions = answerSides(BALANCE, extra);
    const other = [dc('143505', 120 * M), dc('310505', null, 90 * M), dc('370505', null, 30 * M)];
    expect(plan(other, { ...extra, decisions }).pending?.column).toBe('sides');
  });

  it('cartera ya registrada y 370505 «No está en el archivo»: `opening_plug` por la diferencia exacta, y bloquea', () => {
    const file = [dc('130505', 100 * M), dc('310505', null, 100 * M)];
    const decisions = { [DOUBLE]: OPENING_VALUES.discount, [`${DOUBLE}:${doubleCountColumn('370505')}`]: NOT_IN_FILE };
    const extra = { recorded: [recorded('130505', 100 * M, { source: 'portfolio' }), recorded('370505', -100 * M, { source: 'portfolio' })], decisions };
    const p = plan(file, extra);
    expect(p.pending).toMatchObject({ kind: 'opening_plug', details: { difference: (100 * M).toFixed(2), missing_side: 'debit' } });
    expect(p.pending?.message).toContain('370505 no está en tu archivo: ya tiene $100.000.000 de la cartera');
    const done = plan(file, { ...extra, decisions: { ...decisions, opening_plug: p.pending!.options[0].value } });
    expect(done.pending).toBeNull();
    expect(lines(done)).toEqual([['310505', 0, 100 * M], ['370505', 100 * M, 0]]);
    expect(done.lines[1].description).toBe(PLUG_DESCRIPTION);
  });

  describe('«No está en el archivo» y el archivo trae saldo en ese grupo (u5-39)', () => {
    const accounts = new Map([...CODES, '143501'].map((c) => [c, account(c)]));
    const no = (...codes: string[]) => ({ [DOUBLE]: OPENING_VALUES.discount, ...Object.fromEntries(codes.map((c) => [`${DOUBLE}:${doubleCountColumn(c)}`, NOT_IN_FILE])) });
    const file = [dc('143501', 120), dc('310505', null, 120)];

    it('las dos cuentas se compensan y el balance cuadra: lo avisa y pide confirmarlo antes de cargar', () => {
      const extra = { accounts, recorded: [recorded('143505', 120), recorded('370505', -120)], decisions: no('143505', '370505') };
      const open = plan(file, extra);
      expect(open.cards.map((c) => c.kind)).not.toContain('opening_plug');
      expect(open.pending).toMatchObject({ kind: DOUBLE, column: 'absent', details: { accounts: ['143505'], count: 1 } });
      expect(open.pending?.message).toBe('Dijiste que 143505 no está en tu archivo, pero trae $120 en 143501, de la misma cuenta 1435: si es lo mismo, quedará dos veces. Cambia esa respuesta antes de cargar');
      const [{ value }] = open.pending!.options;
      const done = plan(file, { ...extra, decisions: { ...extra.decisions, [`${DOUBLE}:absent`]: value } });
      expect([done.pending, lines(done)]).toEqual([null, [['143501', 120, 0], ['310505', 0, 120]]]);
      // Another amount recorded is another question.
      const more = { ...extra, recorded: [recorded('143505', 130), recorded('370505', -130)], decisions: { ...extra.decisions, [`${DOUBLE}:absent`]: value } };
      expect(plan(file, more).pending?.column).toBe('absent');
    });

    it('sin saldo en el grupo no hay nada que avisar', () => {
      const other = [dc('110505', 120), dc('310505', null, 120)];
      expect(plan(other, { accounts, recorded: [recorded('143505', 120), recorded('370505', -120)], decisions: no('143505', '370505') }).pending).toBeNull();
    });

    it('la subcuenta hermana viene al lado contrario de lo registrado: lo dice', () => {
      const asked = (net: number) => plan([dc('143501', net > 0 ? net : null, net < 0 ? -net : null), dc('310505', net < 0 ? -net : null, net > 0 ? net : null)], {
        accounts, recorded: [recorded('143505', 120), recorded('310505', -120)], decisions: { [DOUBLE]: OPENING_VALUES.discount },
      }).cards.find((c) => c.column === doubleCountColumn('143505'))!.message;
      expect(asked(-50)).toContain('trae $50 en 143501, de la misma cuenta 1435, al lado contrario de lo registrado');
      expect(asked(50)).not.toContain('contrario');
    });
  });

  it('«Descontar» solo toca las cuentas ya registradas: 135515, 138005 y 221005 cargan completas', () => {
    const file = [dc('130505', 100), dc('135515', 30), dc('138005', 20), dc('221005', null, 50), dc('370505', null, 100)];
    const extra = {
      recorded: [recorded('130505', 100, { source: 'portfolio' }), recorded('370505', -100, { source: 'portfolio' })],
      decisions: { [DOUBLE]: OPENING_VALUES.discount },
    };
    const p = plan(file, extra);
    expect(p.pending).toBeNull();
    expect(lines(p)).toEqual([['135515', 30, 0], ['138005', 20, 0], ['221005', 0, 50]]);
  });

  it('por tercero: se descuenta de la fila de cada uno, con o sin dígito de verificación', () => {
    const file = [
      dc('130505', 70, null, { third_party_tax_id: '900123456-8' }),
      dc('130505', 30, null, { third_party_tax_id: '800200300' }),
      dc('370505', null, 100),
    ];
    const extra = {
      recorded: [recorded('130505', 50, { source: 'portfolio', third_party_tax_id: '900123456' }), recorded('370505', -50, { source: 'portfolio' })],
      decisions: { [DOUBLE]: OPENING_VALUES.discount },
    };
    const p = plan(file, extra);
    expect(p.pending).toBeNull();
    expect(p.lines.map((l) => [l.account_code, l.third_party_tax_id, l.debit.toNumber(), l.credit.toNumber()])).toEqual([
      ['130505', '900123456-8', 20, 0], ['130505', '800200300', 30, 0], ['370505', null, 0, 50],
    ]);
  });

  it('todas las filas quedan descontadas pero falta sacar lo de otro tercero: se escribe, y cuadra', () => {
    const file = [dc('130505', 60, null, { third_party_tax_id: '800200300' }), dc('220505', null, 60, { third_party_tax_id: '700100200' })];
    const own = { source: 'portfolio' as const };
    const extra = {
      recorded: [
        recorded('130505', 60, { ...own, third_party_tax_id: '800200300' }), recorded('130505', 40, { ...own, third_party_tax_id: '900123456' }),
        recorded('220505', -60, { ...own, third_party_tax_id: '700100200' }), recorded('220505', -40, { ...own, third_party_tax_id: '900999999' }),
      ],
      decisions: { [DOUBLE]: OPENING_VALUES.discount },
    };
    const p = plan(file, { ...extra, decisions: answerSides(file, extra) });
    expect([p.pending, p.table_errors]).toEqual([null, []]);
    expect(lines(p)).toEqual([['130505', 0, 40], ['220505', 40, 0]]);
    expect([...p.rows.values()].filter((r) => r.action === 'create')).toHaveLength(1);
  });

  it('el archivo trae la cuenta en cero: lo registrado sale con su propia línea y la cuenta queda en 0', () => {
    const file = [dc('143505', 0), dc('110505', 500), dc('370505', null, 500)];
    const extra = {
      recorded: [recorded('1435', 120), recorded('370505', -120)],
      decisions: { [DOUBLE]: OPENING_VALUES.discount },
    };
    const p = plan(file, { ...extra, decisions: answerSides(file, extra) });
    expect([p.pending, p.table_errors]).toEqual([null, []]);
    expect(lines(p).sort()).toEqual([['110505', 500, 0], ['143505', 0, 120], ['370505', 0, 380]]);
    expect(messages(p)[0]).toEqual([expect.stringContaining('El archivo trae 0')]);
  });

  it('«Reemplazar» un balance cuando todo lo del archivo ya está registrado: se frena y dice qué hacer, no queda en silencio', () => {
    const file = [dc('130505', 100), dc('370505', null, 100)];
    const own = { kind: 'import' as const, entry_id: 41, entry_number: 'AE-2026-000041', entry_date: '2026-12-31', status: 'posted' as const, source_id: 9, account_count: 2, replaceable: true, run_number: 120 };
    const base = { recorded: [recorded('130505', 100, { source: 'portfolio' }), recorded('370505', -100, { source: 'portfolio' })], openings: [own] };
    const decisions = { opening_exists: OPENING_VALUES.replace(41), [DOUBLE]: OPENING_VALUES.discount };
    const p = plan(file, { ...base, decisions });
    expect([p.pending, p.lines]).toEqual([null, []]);
    expect(p.table_errors).toEqual([expect.stringContaining('los saldos de la importación #120 seguirían vigentes. Para quitarlos, deshaz esa importación')]);
    expect([...p.rows.values()].map((r) => r.action)).toEqual(['error', 'skip']);
    // With something left to load it replaces as always, and without an opening to replace nothing is wrong.
    expect(plan([dc('130505', 100), dc('110505', 50), dc('370505', null, 150)], { ...base, decisions }).table_errors).toEqual([]);
    expect(plan(file, { ...base, openings: [], decisions: { [DOUBLE]: OPENING_VALUES.discount } }).table_errors).toEqual([]);
  });

  it('entre una subcuenta en cero y otra con saldo, responde la que tiene saldo', () => {
    const [only] = attributeRecorded([recorded('1435', 120)], ['143510'], () => null, () => null, ['143505']);
    expect(only).toMatchObject({ leaf: '143510', how: 'only_below' });
  });

  it('sin cuentas debajo ofrece las del mismo grupo de 4 dígitos, y no elige ni con una sola (PERLA-CARTERA N2)', () => {
    const of = (answer: string | null = null, file = ['143501', '110505']) => attributeRecorded([recorded('143505', 120)], file, () => null, () => answer)[0];
    expect(of()).toMatchObject({ options: ['143501'], leaf: null, how: 'asks' });
    expect(of('143501')).toMatchObject({ leaf: '143501', how: 'chosen' });
    expect(of(NOT_IN_FILE)).toMatchObject({ leaf: null, how: 'absent' });
    expect(of(null, ['143001', '110505']).options).toEqual([]);
    // With one that does hang from it, the sisters are not offered.
    expect(of(null, ['143501', '14350501'])).toMatchObject({ options: ['14350501'], leaf: '14350501', how: 'only_below' });
  });

  it('dice que no está y el archivo trae ese grupo: se muestra antes de cuadrar; registrado después del corte: dice desde cuándo coincide (N2, N3)', () => {
    const file = [dc('143501', 120), dc('370505', null, 120)];
    const stock = (until?: string) => [recorded('143505', 120, { until }), recorded('370505', -120, { until })];
    const said = plan(file, { recorded: stock(), decisions: { [DOUBLE]: OPENING_VALUES.discount, [`${DOUBLE}:account:143505`]: NOT_IN_FILE } });
    expect(said.cards.find((c) => c.kind === 'opening_plug')?.message).toContain('trae $120 en 143501, de la misma cuenta 1435');
    const card = (until?: string) => plan(file, { recorded: stock(until) }).cards.find((c) => c.kind === DOUBLE)!;
    expect(card('2026-12-31').message).not.toContain('posterior al corte');
    expect(card('2027-01-10').message).toContain('desde el 10/01/2027');
  });

  it('la cuenta se ubica por el plan, no por un código fijo', () => {
    const parents: Record<string, string> = { '1499': '1435', '1435': '14' };
    expect([isBelow('143505', '1435', () => null), isBelow('1435', '1435', () => null), isBelow('1499', '1435', (c) => parents[c]), isBelow('110505', '1435', () => null)]).toEqual([true, false, true, false]);
    // Entries that cancel each other leave nothing to place.
    expect(attributeRecorded([recorded('1435', 0)], ['143505'], () => null, () => null)).toEqual([]);
  });
});

describe('u5-32 · un solo tercero, venga como venga su documento', () => {
  it('NIT con el dígito pegado en el balance y con guion en la cartera: el descuento cae en su fila', () => {
    const party = (tax: string) => ({ third_party_tax_id: tax, third_party_name: 'Andina' });
    const file = [dc('130505', 100, null, party('9001234568')), dc('130505', 50, null, party('1020304050')), dc('370505', null, 150)];
    const p = plan(file, { recorded: [recorded('130505', 100, { ...party('900123456') }), recorded('370505', -100)], decisions: { [DOUBLE]: 'discount' } });
    expect(p.lines.map((l) => [l.account_code, l.third_party_tax_id, l.debit.minus(l.credit).toNumber()])).toEqual([['130505', '1020304050', 50], ['370505', null, -50]]);
  });

  it('documento de más de 50 caracteres: se dice en su celda y en ninguna otra', () => {
    const p = plan([dc('110505', 100, null, { third_party_tax_id: '9'.repeat(51) }), dc('310505', null, 100)]);
    expect([...p.rows.values()].map((r) => r.action)).toEqual(['error', 'create']);
    expect(p.rows.get(1)!.issues.find((i) => i.severity === 'error')).toMatchObject({ field: 'third_party_tax_id', code: 'third_party_too_long', message: expect.stringContaining('más de 50 caracteres') });
  });
});

describe('u3-12 · D17 antes de su fase (§16.1, §18.4.2)', () => {
  it('con los saldos iniciales sin encender no pregunta nada ni lee la base', async () => {
    const unread = new Proxy({}, { get: () => { throw new Error('leyó la base'); } });
    const card = (OpeningBalancesImportTarget.prototype.subledgersCards as (...args: unknown[]) => Promise<unknown>)
      .call(Object.assign(Object.create(OpeningBalancesImportTarget.prototype), { key: 'opening_balances', prisma: unread }), { store_id: 1, organization_id: 1 }, 1);
    expect(importTargetEnabled('opening_balances')).toBe(false);
    await expect(card).resolves.toEqual([]);
  });
});

describe('u3-12 · lo que quedó de los saldos iniciales (u3-10)', () => {
  it('110505 con su único auxiliar excluido por la persona sigue siendo un total: no carga', () => {
    const p = plan([dc('110505', 100), dc('143505', 50), dc('370505', null, 50)], { excluded_rows: rows([dc('11050501', 100)]) });
    expect([...p.rows.values()].map((r) => r.action)).toEqual(['skip', 'create', 'create']);
    expect(messages(p)[0]).toEqual(['110505 es un total: se cargan sus subcuentas.']);
  });

  it('la llave de apertura mal mapeada se dice en la vista previa aunque el balance cuadre', () => {
    const p = plan([dc('110505', 100), dc('310505', null, 100)], { equity: { account: null, configured_code: '3705' } });
    expect(p.table_errors).toEqual(['La cuenta de Apertura: patrimonio apunta a 3705, que no acepta movimiento: elige una subcuenta en Contabilidad → Mapeo de cuentas']);
  });

  it('más de dos decimales: se dice solo si redondear mueve la diferencia', () => {
    const moved = plan([dc('110505', 100.004), dc('310505', null, 100)]);
    expect(messages(moved).flat()).toEqual([expect.stringContaining('Redondeamos a dos decimales 1 saldo de tu archivo: eso mueve la diferencia del balance en $0,004')]);
    expect(messages(plan([dc('110505', 100.004), dc('310505', null, 100.004)])).flat()).toEqual([]);
  });
});

describe('u3-12 · cartera de apertura: qué se carga y qué se pregunta (§5.3.4)', () => {
  const ANA: PortfolioParty = { id: 5, tax_id: '900123456-8', names: ['Distribuidora Andina S.A.S.'] };
  const texts = { party: { the: 'el cliente', one: 'cliente', many: 'clientes', where: 'Clientes' }, account: 'Cuentas por cobrar', movement: 'venta' };
  const portfolio = (data: Data[], extra: Partial<PortfolioPlanInput> = {}) =>
    planPortfolio({ rows: rows(data), parties: [ANA], decisions: {}, cutoff: CUTOFF, accounting_excluded: false, posts: true, not_ready: [], broken_accounts: [], texts, ...extra });
  const DOC = { document_number: 'FV-1', party_tax_id: '900.123.456', issue_date: '2026-11-01', due_date: '2026-12-01', balance: '1.000.000' };
  const said = (p: ReturnType<typeof portfolio>) => [...p.rows.values()].flatMap((r) => r.issues.map((i) => i.message));

  it('un documento por fila, con el cliente encontrado por su NIT sin dígito de verificación', () => {
    const p = portfolio([DOC]);
    expect([p.cards, p.pending, p.table_errors, said(p)]).toEqual([[], null, [], []]);
    expect(p.rows.get(1)?.document).toMatchObject({ document_number: 'FV-1', party_id: 5, issue_date: '2026-11-01', due_date: '2026-12-01' });
    expect(p.total.toNumber()).toBe(M);
  });

  it('NIT con el dígito de verificación pegado: es el mismo cliente, venga así en el archivo o en Vendix', () => {
    const stuck = { ...DOC, party_tax_id: '9001234568' };
    expect(portfolio([stuck]).rows.get(1)?.document?.party_id).toBe(5);
    expect(portfolio([stuck], { parties: [{ ...ANA, tax_id: '900123456' }] }).rows.get(1)?.document?.party_id).toBe(5);
    expect(portfolio([DOC], { parties: [{ ...ANA, tax_id: '9001234568' }] }).rows.get(1)?.document?.party_id).toBe(5);
    expect(partyTaxId('9001234568')).toEqual({ digits: '900123456', dv: '8' });
    // Another digit is another document, and a cédula of ten digits is never cut.
    expect(portfolio([{ ...DOC, party_tax_id: '9001234567' }]).pending?.kind).toBe('relation');
    expect(partyTaxId('1020304050').digits).toBe('1020304050');
  });

  it('sin fecha de emisión usa el corte; un documento ya vencido, su vencimiento', () => {
    const p = portfolio([{ ...DOC, issue_date: null, due_date: '2027-01-15' }, { ...DOC, issue_date: null }]);
    expect([...p.rows.values()].map((r) => r.document?.issue_date)).toEqual(['2026-12-31', '2026-12-01']);
  });

  it('cada dato que falta o no sirve se dice en su celda', () => {
    const p = portfolio([
      { ...DOC, balance: null }, { ...DOC, balance: -5 }, { ...DOC, balance: 'mucho' }, { ...DOC, due_date: null },
      { ...DOC, due_date: 'pronto' }, { ...DOC, due_date: '2026-10-01' }, { ...DOC, party_tax_id: null },
    ]);
    expect(said(p)).toEqual([
      'Falta el saldo pendiente.', 'El saldo debe ser mayor que cero.', '«mucho» no es un valor en Saldo pendiente.', 'Falta la fecha de vencimiento.',
      '«pronto» no es una fecha en Fecha de vencimiento.', 'El vencimiento (01/10/2026) es anterior a la emisión (01/11/2026).', 'Falta el cliente: escribe su NIT o su nombre.',
    ]);
    expect([...p.rows.values()].every((r) => r.action === 'error')).toBe(true);
  });

  it('un saldo con más de dos decimales dice cuánto se carga; menos de un centavo no es «cero»', () => {
    const p = portfolio([{ ...DOC, balance: 1000.456 }, { ...DOC, balance: 0.004 }, { ...DOC, document_number: 'FV-2', balance: 1000.45 }]);
    expect(said(p)).toEqual(['El saldo se redondea a dos decimales: se carga $1.000,46.', 'El saldo es menor que un centavo: no hay nada que cargar.']);
    expect([...p.rows.values()].map((r) => r.action)).toEqual(['create', 'error', 'create']);
    expect(p.total.toNumber()).toBe(2000.91);
  });

  it('un cliente que no existe: tarjeta, y dejar fuera sus documentos carga el resto', () => {
    const file = [DOC, { ...DOC, party_tax_id: '70111222', party_name: 'Beto' }];
    const p = portfolio(file);
    expect(p.pending).toMatchObject({ kind: 'relation', message: '1 cliente no existe en Vendix: Beto' });
    expect([...p.rows.values()].map((r) => r.action)).toEqual(['create', 'error']);
    const out = portfolio(file, { decisions: { relation: p.pending!.options[1].value } });
    expect([out.pending, [...out.rows.values()].map((r) => r.action), out.total.toNumber()]).toEqual([null, ['create', 'skip'], M]);
    // Another person missing asks again.
    expect(portfolio([...file, { ...DOC, party_tax_id: '80111222' }], { decisions: { relation: p.pending!.options[1].value } }).pending?.kind).toBe('relation');
  });

  const issuesOf = (p: ReturnType<typeof portfolio>, id: number) => p.rows.get(id)!.issues.map((i) => [i.code, i.severity]);
  const live = (extra: object = {}) => ({ party_id: 5, document_number: ' fv-1 ', due_date: '2026-12-01', balance: new Prisma.Decimal(M), original_amount: new Prisma.Decimal(M), imported: false, ...extra });

  it('el mismo documento dos veces en el archivo: pide confirmación escrita, y sin ella no carga; cuotas, solo aviso (u5-32)', () => {
    const p = portfolio([DOC, { ...DOC, document_number: 'fv-1', party_tax_id: '9001234568', balance: 1_000_000 }]);
    expect(p.pending).toMatchObject({ kind: 'opening_double_count', impact: 'high', details: { count: 1 } });
    expect(p.pending!.message).toContain('1 documento ya está en otra fila del archivo, con el mismo tercero, número, vencimiento y saldo');
    expect(p.pending!.options.map((o) => o.value)).toEqual(['exclude', 'load_anyway']);
    // Nothing is left out by itself.
    expect([...p.rows.values()].map((r) => r.action)).toEqual(['create', 'create']);
    const answered = (value: string) => portfolio([DOC, DOC], { decisions: { opening_double_count: value } });
    expect([answered('load_anyway').pending, answered('load_anyway').total.toNumber()]).toEqual([null, 2 * M]);
    expect([answered('exclude').pending, answered('exclude').total.toNumber(), [...answered('exclude').rows.values()].map((r) => r.action)]).toEqual([null, M, ['create', 'skip']]);

    const instalments = portfolio([DOC, { ...DOC, due_date: '2027-01-01' }, { ...DOC, due_date: '2027-02-01' }]);
    expect([instalments.cards, instalments.total.toNumber()]).toEqual([[], 3 * M]);
    expect([1, 2, 3].map((id) => issuesOf(instalments, id))).toEqual(Array(3).fill([['document_repeated', 'warning']]));
    // Without a number there is nothing to compare, and another third party is another document.
    expect(portfolio([{ ...DOC, document_number: null }, { ...DOC, document_number: null }]).cards).toEqual([]);
  });

  it('contra la cartera vigente: igual pide confirmación; con otro saldo o vencimiento, aviso (u5-32)', () => {
    const same = portfolio([DOC], { existing: [live()] });
    expect(same.pending).toMatchObject({ kind: 'opening_double_count', message: expect.stringContaining('ya está en Cartera') });
    // Neither the balance it has nor the one it had: it is only said (Q5), with what was left of it.
    const paid = portfolio([{ ...DOC, balance: 700_000 }], { existing: [live({ balance: new Prisma.Decimal(400_000), since: 'partial' })] });
    expect([paid.cards, issuesOf(paid, 1)]).toEqual([[], [['document_repeated', 'warning']]]);
    expect(paid.rows.get(1)!.issues[0].message).toMatch(/en Cartera y tiene abonos, con vencimiento .* y saldo \$400\.000 de \$1\.000\.000/);
    const other = portfolio([DOC], { existing: [live({ due_date: '2027-03-01' })] });
    expect([other.cards, issuesOf(other, 1)]).toEqual([[], [['document_repeated', 'warning']]]);
    expect(portfolio([DOC], { existing: [live({ party_id: 6 })] }).cards).toEqual([]);
  });

  it('la tarjeta y la fila dicen qué coincide: el saldo que tiene hoy, o el valor que tenía', () => {
    const said = (balance: number) => {
      const p = portfolio([{ ...DOC, balance }], { existing: [live({ balance: new Prisma.Decimal(400_000), since: 'partial' })] });
      return [p.pending!.message, p.rows.get(1)!.issues[0].message];
    };
    expect(said(400_000)).toEqual([expect.stringContaining('vencimiento y saldo:'), expect.stringContaining('el mismo vencimiento y saldo')]);
    expect(said(1_000_000)).toEqual([expect.stringContaining('saldo, o el valor que tenían:'), expect.stringContaining('y el valor que tenía')]);
  });

  it.each([
    ['paid', 0, 'se pagó'],
    ['partial', 400_000, 'tiene abonos'],
    ['written_off', 0, 'se castigó'],
  ])('un documento que ya se movió (%s) y vuelve por su valor original pide CARGAR y dice por qué (PERLA-U532 C)', (since, left, why) => {
    const p = portfolio([DOC], { existing: [live({ balance: new Prisma.Decimal(left), since })] });
    expect(p.pending).toMatchObject({ kind: 'opening_double_count', message: expect.stringContaining(`(${why})`) });
    expect(p.rows.get(1)!.issues[0].message).toContain(`ya está en Cartera y ${why}`);
    const out = portfolio([DOC], { existing: [live({ balance: new Prisma.Decimal(left), since })], decisions: { opening_double_count: 'exclude' } });
    expect([out.rows.get(1)!.action, out.rows.get(1)!.issues[0].message]).toEqual(['skip', expect.stringContaining(why)]);
    // The one still open says it better: it is the debt that would be twice.
    const two = portfolio([DOC], { existing: [live({ balance: new Prisma.Decimal(left), since }), live()] });
    expect(two.rows.get(1)!.issues[0].message).not.toContain(why);
  });

  it('cartera contra asientos históricos: «Sí» solo si hay saldo, y recomendada solo si coinciden (PERLA-O6)', () => {
    const texts = { account: 'Cuentas por cobrar' };
    const ask = (history: number, documents: number, accounts = ['130505']) => portfolioOverlapCard({ net: D(history), accounts }, D(documents), '130505', '2026-12-31', texts);
    const same = ask(100, 100);
    expect(same.options.map((o) => o.value)).toEqual(['included:100.00:100.00', 'post:100.00']);
    expect(same.options[0].description).toContain('Recomendada');
    expect(same.options.map((o) => isTypedPortfolioChoice(o.value))).toEqual([false, true]);
    const short = ask(80, 100);
    expect(short.options[0].description).toContain('A tus asientos les faltan $20');
    expect(short.options[0].description).not.toContain('Recomendada');
    expect(isTypedPortfolioChoice(short.options[0].value)).toBe(true);
    expect(ask(130, 100).options[0].description).toContain('quedan $30 sin documentos');
    const none = ask(0, 100);
    expect(none.options.map((o) => [o.value, isTypedPortfolioChoice(o.value)])).toEqual([['post:0.00', false]]);
    expect(['exclude', 'load:1305=5.00'].map(isTypedPortfolioChoice)).toEqual([false, true]);
    // The 4 digits are the same and the exact account is not: it is said.
    expect(same.message).not.toContain('Tus asientos usan');
    expect(ask(100, 100, ['130505', '130510']).message).toContain('Tus asientos usan la cuenta 130510 y tu cartera la 130505: los cobros y pagos irán a la de tu cartera. ¿Ya incluyen');
  });

  it('lo que otra cartera ya usó de los históricos no se ofrece otra vez (u5-39)', () => {
    const ask = (documents: number, used: number, others = 0) =>
      portfolioOverlapCard({ net: D(100), accounts: ['130505'] }, D(documents), '130505', '2026-12-31', { account: 'Cuentas por cobrar' }, { used: D(used), others: D(others) });
    const spent = ask(100, 100);
    expect(spent.options.map((o) => [o.value, isTypedPortfolioChoice(o.value)])).toEqual([['post:0.00', false]]);
    expect(spent.options[0].description).toContain('queda en $200');
    expect(ask(40, 60).options[0]).toMatchObject({ value: 'included:40.00:40.00', description: expect.stringContaining('Recomendada. Coinciden en total.') });
    expect(ask(60, 0, 40).options[0].value).toBe('included:100.00:100.00');
    expect(ask(100, 0, 100).options[0].description).toContain('les faltan $100');
    // What the other sheets answer changes the total of «Sí», never the subject: a «No» stays (revisión 1b).
    expect([ask(60, 0, 40).subject, ask(60, 0, 40).options[1].value]).toEqual([ask(60, 0).subject, ask(60, 0).options[1].value]);
    expect(ask(60, 0).subject).not.toBe(ask(70, 0).subject);
  });

  describe('D17 por separado (PERLA-CARTERA N1)', () => {
    const book = (balance: number, coming: number, extra: Partial<SubledgersFigures> = {}): SubledgersFigures =>
      ({ stores: [1], subject: 'run', names: [], group: '1305', mapped: '130505', accounts: ['130505'], balance: D(balance), used: D(0), coming: D(coming), ...extra });
    it('coinciden: recomienda «Sí»; difieren: lo dice y pide CARGAR; sin saldo: no ofrece «Sí»', () => {
      const same = subledgersCardOf('receivables', [book(100, 100)], null);
      expect([same.suggested, isTypedSubledgersYes(same.options[0].value)]).toEqual(['yes:100.00:100.00', false]);
      expect(same.details.message).toBe('¿Tus saldos contables ya incluyen la cartera de clientes? El balance trae $100 en Cuentas por cobrar (130505), y vas a cargar $100. Coinciden en total.');
      const short = subledgersCardOf('receivables', [book(80, 100)], null);
      expect([short.suggested, isTypedSubledgersYes(short.options[0].value)]).toEqual([null, true]);
      expect(short.details.message).toContain('Al balance le faltan $20');
      // A balance on the other side brings none of it either.
      for (const none of [0, -30]) expect(subledgersCardOf('receivables', [book(none, 100, { accounts: [] })], null).options.map((o) => o.value)).toEqual(['no']);
      // Nothing in the mapping: there is no account to name.
      const unmapped = subledgersCardOf('receivables', [book(0, 100, { accounts: [], group: '', mapped: '' })], null).details.message;
      expect(unmapped).toContain('No podemos comparar tu balance: falta la cuenta de Cuentas por cobrar en Contabilidad → Mapeo de cuentas');
      expect(unmapped).not.toContain('no trae saldo');
      // It brings it, on the other side: it is not «nada».
      const contrary = subledgersCardOf('receivables', [book(-30, 100)], null).details.message;
      expect(contrary).toContain('El balance trae $30 de Cuentas por cobrar (1305) al lado contrario');
      expect(contrary).not.toContain('no trae saldo');
    });
    it('«No» con un balance que sí lo trae dice que puede quedar dos veces', () => {
      expect(subledgersCardOf('receivables', [book(100, 100)], null).options[1].description).toContain('Si es lo mismo, quedará dos veces');
      expect(subledgersCardOf('receivables', [book(0, 100)], null).options[0].description).not.toContain('dos veces');
    });
    it('dos contabilidades: la que no lo trae hace su asiento, y dos diferencias que se compensan también piden CARGAR', () => {
      const stores = [{ id: 1, name: 'Norte' }, { id: 2, name: 'Sur' }];
      const [north, south] = [book(80, 100, { names: ['Norte'] }), book(100, 80, { stores: [2], names: ['Sur'], subject: 'live:7' })];
      const both = subledgersCardOf('stock', [north, south], stores);
      expect([both.options[0].value, isTypedSubledgersYes(both.options[0].value)]).toEqual(['yes:80.00:100.00+100.00:80.00', true]);
      const one = subledgersCardOf('stock', [north, { ...south, balance: D(0), accounts: [] }], stores);
      expect(one.details).toMatchObject({ stores: [stores[0]], without: [stores[1]] });
    });
    it('«No» a un balance que no traía nada no responde por otro que sí trae', () => {
      expect(subledgersCardOf('stock', [book(0, 10)], null).subject).not.toBe(subledgersCardOf('stock', [book(10, 10)], null).subject);
    });
  });

  it('al cargar, un repetido que la tarjeta no mostró vuelve a preguntar; uno menos, no (u5-32)', () => {
    const file = [DOC, DOC, { ...DOC, document_number: 'FV-2' }];
    const card = portfolio(file).cards[0];
    const { accounts, count } = card.details as { accounts: string[]; count: number };
    const loading = (existing: ReturnType<typeof live>[], answered = { keys: accounts, count, mark: card.subject! }) =>
      portfolio(file, { existing, decisions: { opening_double_count: 'load_anyway' }, answered_repeats: answered }).pending;
    expect(loading([])).toBeNull();
    expect(loading([live({ document_number: 'FV-2' })])?.kind).toBe('opening_double_count');
    expect(loading([], { keys: [...accounts, 'otro'], count: 2, mark: 'x' })).toBeNull();
    // Now also the first one is in Cartera: nobody was asked about it.
    expect(loading([live()])?.kind).toBe('opening_double_count');
  });

  it('lo que Revisar dejó por fuera sigue por fuera al cargar, aunque el otro ya no sea idéntico (u5-32)', () => {
    const left = portfolio([DOC], { existing: [live({ balance: new Prisma.Decimal(400_000) })], decisions: { opening_double_count: 'exclude' }, kept_out: new Set([1]) });
    expect([left.cards, left.pending, left.rows.get(1)!.action, left.total.toNumber()]).toEqual([[], null, 'skip', 0]);
    // The rows that do load keep asking about what the person did not see.
    const card = portfolio([DOC, DOC, { ...DOC, document_number: 'FV-2' }]).cards[0];
    const { accounts, count } = card.details as { accounts: string[]; count: number };
    const loading = (existing: ReturnType<typeof live>[]) => portfolio([DOC, DOC, { ...DOC, document_number: 'FV-2' }], {
      existing, decisions: { opening_double_count: 'exclude' }, kept_out: new Set([2]), answered_repeats: { keys: accounts, count, mark: card.subject! },
    });
    expect([loading([]).pending, [...loading([]).rows.values()].map((r) => r.action)]).toEqual([null, ['create', 'skip', 'create']]);
    expect(loading([live({ document_number: 'FV-2' })]).pending?.kind).toBe('opening_double_count');
  });

  it('un documento de tercero de más de 50 caracteres es error de su fila, aunque el nombre exista (u5-32)', () => {
    const p = portfolio([DOC, { ...DOC, document_number: 'FV-2', party_tax_id: '7'.repeat(51), party_name: 'Beto' }], { parties: [ANA, { id: 6, tax_id: null, names: ['Beto'] }] });
    expect([...p.rows.values()].map((r) => r.action)).toEqual(['create', 'error']);
    expect(p.rows.get(2)!.issues).toEqual([expect.objectContaining({ field: 'party_tax_id', severity: 'error', message: expect.stringContaining('más de 50 caracteres') })]);
  });

  it('el cliente viene en la misma importación: la respuesta vale al cargar, cuando ya tiene id (u5-32)', () => {
    const file = [DOC, DOC];
    const card = portfolio(file, { parties: [{ ...ANA, id: null }] }).cards[0];
    const { accounts, count } = card.details as { accounts: string[]; count: number };
    const loading = (value: string) =>
      portfolio(file, { parties: [{ ...ANA, id: 77 }], decisions: { opening_double_count: value }, answered_repeats: { keys: accounts, count, mark: card.subject! } });
    expect([loading('exclude').pending, [...loading('exclude').rows.values()].map((r) => r.action)]).toEqual([null, ['create', 'skip']]);
    expect([loading('load_anyway').pending, [...loading('load_anyway').rows.values()].map((r) => r.action)]).toEqual([null, ['create', 'create']]);
  });

  it('emitido después del corte: con asiento entra con aviso; con D17 = «Sí» no entra y dice la salida (u5-32)', () => {
    const later = { ...DOC, document_number: 'FV-9', issue_date: '2027-01-05', due_date: '2027-02-05' };
    const posts = portfolio([DOC, later]);
    expect([posts.pending, posts.total.toNumber(), issuesOf(posts, 2)]).toEqual([null, 2 * M, [['issued_after_cutoff', 'warning']]]);
    const included = portfolio([DOC, later], { posts: false });
    expect([...included.rows.values()].map((r) => r.action)).toEqual(['create', 'skip']);
    expect(included.rows.get(2)!.issues).toEqual([expect.objectContaining({ code: 'issued_after_cutoff', message: 'No se carga: se emitió el 05/01/2027, después del corte (31/12/2026), y tu balance no puede incluirlo. Corrige la fecha de corte o registra el documento como venta.' })]);
  });

  it('por nombre: solo si nadie más lo tiene y no trae otro documento', () => {
    const named = { ...DOC, party_tax_id: null, party_name: ' distribuidora   ANDINA s.a.s. ' };
    expect(portfolio([named]).rows.get(1)?.document?.party_id).toBe(5);
    expect(said(portfolio([named], { parties: [ANA, { ...ANA, id: 6, tax_id: '1' }] }))).toEqual(['Hay 2 clientes con ese dato: escribe el NIT o el documento.']);
    expect(portfolio([{ ...named, party_tax_id: '70111222' }]).pending?.kind).toBe('relation');
  });

  it('«Cuentas por cobrar» apunta a una cuenta mayor: error de tabla con qué hacer; con D17 = «Sí» no se usa', () => {
    const broken_accounts = [{ label: 'Cuentas por cobrar', configured_code: '1305' }];
    expect(portfolio([DOC], { broken_accounts }).table_errors).toEqual([
      'La cuenta de Cuentas por cobrar apunta a 1305, que no acepta movimiento: elige una subcuenta en Contabilidad → Mapeo de cuentas',
    ]);
    expect(portfolio([DOC], { broken_accounts, posts: false }).table_errors).toEqual([]);
  });

  it('`puc_seed = exclude`: ninguna fila carga y cada una dice por qué', () => {
    const p = portfolio([DOC, DOC], { accounting_excluded: true });
    expect([...p.rows.values()].map((r) => r.action)).toEqual(['skip', 'skip']);
    expect(new Set(said(p))).toEqual(new Set(['No se carga: elegiste no cargar las tablas contables de esta importación.']));
  });

  it('los campos piden vencimiento y saldo, y no repiten claves', () => {
    for (const fields of [RECEIVABLES_OPENING_FIELDS, PAYABLES_OPENING_FIELDS]) {
      expect(fields.filter((f) => f.required).map((f) => f.key)).toEqual(['due_date', 'balance']);
      expect(new Set(fields.map((f) => f.key)).size).toBe(fields.length);
    }
  });
});

describe('groupedEvents (u5-37)', () => {
  const fakeTx = (active: boolean) => {
    const calls: string[] = [];
    const written: object[] = [];
    const tx = {
      calls,
      written,
      $queryRaw(this: unknown) {
        return this === tx;
      },
      workflow_definitions: { findFirst: async () => (calls.push('findFirst'), active ? { id: 1 } : null) },
      workflow_outbox: {
        create: async ({ data }: { data: object }) => (calls.push('create'), written.push(data)),
        createMany: async ({ data }: { data: object[] }) => (calls.push('createMany'), written.push(...data)),
      },
    };
    return tx;
  };
  const post = async (tx: any, ids: number[], store_id = 7) => {
    for (const id of ids) {
      await recordTriggerEvent(tx, 'journal_entry.posted', { store_id, journal_entry_id: id, entry_number: `AJ-2026-${id}`, entry_type: 'adjustment', total_debit: 10 });
    }
  };
  const same = (rows: any[]) => rows.map(({ available_at, ...row }) => ({ ...row, dated: available_at instanceof Date }));

  it('pregunta una sola vez por tienda y escribe juntos los mismos avisos, en su orden', async () => {
    const one_by_one = fakeTx(true);
    await post(one_by_one, [1, 2, 3]);
    await post(one_by_one, [4], 8);

    const tx = fakeTx(true);
    const grouped = groupedEvents(tx as never);
    await post(grouped.tx, [1, 2, 3]);
    await post(grouped.tx, [4], 8);
    expect(tx.calls).toEqual(['findFirst', 'findFirst']);
    await grouped.save();
    expect(tx.calls).toEqual(['findFirst', 'findFirst', 'createMany']);
    expect(same(tx.written)).toEqual(same(one_by_one.written));
  });

  it('sin flujos activos no escribe nada, y lo demás sigue siendo la misma transacción', async () => {
    const tx = fakeTx(false);
    const grouped = groupedEvents(tx as never);
    await post(grouped.tx, [1, 2]);
    await grouped.save();
    expect(tx.calls).toEqual(['findFirst']);
    expect((grouped.tx as any).$queryRaw()).toBe(true);
  });
});
