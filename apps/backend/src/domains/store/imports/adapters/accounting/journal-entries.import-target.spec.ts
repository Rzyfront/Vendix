import { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { IMPORT_TARGET_KEYS, type ImportStagingRow } from '../../contracts/imports-contract';
import { DecideDto } from '../../dto/import-staging.dto';
import { AUTO_ENTRIES_CHOICE_MAX, readAutoEntriesChoice, writeAutoEntriesChoice, isPickedInitialStock, isTypedAutoEntriesChoice } from '../../accounting/auto-entries-choice';
import {
  JOURNAL_MAX_LINES,
  acceptedStockDifference,
  compareInitialStock,
  endOfNextMonth,
  journalCandidates,
  journalGroupKey,
  planJournalEntries,
  summaryOf,
  type InitialStockGroup,
  type InitialStockInput,
  type JournalPlan,
  type JournalPlanInput,
} from './journal-entries.plan';
import { JournalEntriesImportTarget } from './journal-entries.import-target';
import type { OpeningAccount } from './opening-balances.plan';

/**
 * u3-11 · asientos históricos, reglas de §6.5 y §6.5.1
 * (odd/tasks/importador-universal.md; D9, D21).
 *
 * Como contador que se pasa a Vendix, quiero que el Importador me diga qué
 * asientos carga y cuáles no —y por qué— antes de contabilizarlos, para no
 * repetir ni perder ninguno.
 *
 * Pasos en pantalla: Importador → subir los asientos → revisar los que no
 * cuadran → responder las tarjetas → «Cargar».
 */

type Data = Record<string, unknown>;
const D = (n: number) => new Prisma.Decimal(n);

const account = (code: string, extra: Partial<OpeningAccount> = {}): OpeningAccount => ({
  id: Number(code), code, name: `Cuenta ${code}`, account_type: 'asset', nature: 'debit', accepts_entries: code.length >= 6, is_active: true, ...extra,
});
const PLAN = ['1435', '110505', '130505', '143505', '220505', '310505', '510506', '280505', '280510'].map((c) => account(c));
PLAN.push(account('111005', { is_active: false }));

const period = (id: number, name: string, start: string, end: string, status = 'open') => ({ id, name, start, end, status });
const OPEN = [period(9, 'Septiembre 2026', '2026-09-01', '2026-09-30'), period(10, 'Octubre 2026', '2026-10-01', '2026-10-31')];
const NO_STOCK: InitialStockInput = { prefix: '1435', groups: [], books: [], opening: [] };

const rows = (data: Data[]): ImportStagingRow[] =>
  data.map((d, i) => ({ id: i + 1, table_id: '1', row_ref: `1:s1:${i + 1}`, row_number: i + 1, data: d, action: 'create', status: 'valid', issues: [] }) as unknown as ImportStagingRow);
const plan = (data: Data[], extra: Partial<JournalPlanInput> = {}): JournalPlan =>
  planJournalEntries({
    rows: rows(data),
    accounts: new Map(PLAN.map((a) => [a.code, a])),
    decisions: {},
    calendar: { periods: OPEN, locked_years: new Set(), declarations: [] } as JournalPlanInput['calendar'],
    may_create: true,
    may_void: true,
    shared_stores: null,
    accounting_excluded: false,
    not_ready: [],
    opening_cutoff: null,
    autos: [],
    stock: NO_STOCK,
    ...extra,
  });

const line = (voucher: string | null, account_code: string, debit: unknown, credit: unknown = null, entry_date = '15/10/2026', extra: Data = {}): Data =>
  ({ voucher, account_code, debit, credit, entry_date, ...extra });
/** A balanced entry of two lines. */
const pair = (voucher: string | null, amount: number, date = '15/10/2026', [debit, credit]: readonly string[] = ['510506', '110505']): Data[] =>
  [line(voucher, debit, amount, null, date), line(voucher, credit, null, amount, date)];
const codes = (p: JournalPlan) => p.excluded.map((e) => e.code);
const kinds = (p: JournalPlan) => p.cards.map((c) => c.kind);
const card = (p: JournalPlan, kind: string) => p.cards.find((c) => c.kind === kind)!;
const messagesOf = (p: JournalPlan, row: number) => p.rows.get(row)!.issues.map((i) => i.message);

describe('condiciones de Perla antes de encender (u5-33)', () => {
  const PURCHASE = ['143505', '220505'];
  const notice = (p: JournalPlan, key: string) => p.notices.filter((n) => n.key === `imports.notice.${key}`).map((n) => n.params?.message);

  it('Q2: lo que falta por cargar pregunta con su valor; la hoja completa no pregunta', () => {
    const gaps = [{ prefix: '1435', missing: D(300), run_number: 12, siblings: D(0) }];
    const short = plan(pair('FC-1', 200, '15/10/2026', PURCHASE), { gaps });
    expect(short.pending).toMatchObject({ kind: 'stock_difference', details: { missing: '100.00', run_number: 12 }, message: expect.stringContaining('$100 menos') });
    expect(short.pending!.options.map((o) => o.value)).toEqual(['accept:100.00']);
    const accepted = (value: string) => plan(pair('FC-1', 200, '15/10/2026', PURCHASE), { gaps, decisions: { stock_difference: value } }).pending;
    expect([accepted('accept:100.00'), accepted('accept:300.00')?.kind]).toEqual([null, 'stock_difference']);
    expect(plan(pair('FC-1', 300, '15/10/2026', PURCHASE), { gaps }).cards).toEqual([]);
    expect([acceptedStockDifference('accept:-5.00')?.toNumber(), acceptedStockDifference('load')]).toEqual([-5, null]);
  });

  it('dos cuentas pendientes por un cambio de mapeo (u5-51): cada una con su diferencia, y la respuesta vale por cuenta', () => {
    const gaps = [
      { prefix: '1435', missing: D(300), run_number: 12, siblings: D(0) },
      { prefix: '1105', missing: D(100), run_number: 12, siblings: D(0) },
    ];
    const short = plan(pair('FC-1', 200, '15/10/2026', PURCHASE), { gaps });
    expect(short.pending).toMatchObject({ kind: 'stock_difference', message: expect.stringMatching(/\$100 menos en la cuenta 1435 y \$100 menos en la cuenta 1105/) });
    const [{ value }] = short.pending!.options;
    expect(value).toBe('accept:1435=100.00;1105=100.00');
    expect(['1435', '1105', '14'].map((prefix) => acceptedStockDifference(value, prefix)?.toNumber() ?? null)).toEqual([100, 100, null]);
    expect(plan(pair('FC-1', 200, '15/10/2026', PURCHASE), { gaps, decisions: { stock_difference: value } }).pending).toBeNull();
    expect(plan(pair('FC-1', 200, '15/10/2026', PURCHASE), { gaps, decisions: { stock_difference: 'accept:100.00' } }).pending?.kind).toBe('stock_difference');
  });

  describe('u5-57 · de qué cuenta es la diferencia', () => {
    const gap = (prefix: string, missing: number, run_number = 12) => ({ prefix, missing: D(missing), run_number, siblings: D(0) });
    const short = (gaps: ReturnType<typeof gap>[], said?: string, difference_account: string | null = null) =>
      plan(pair('FC-1', 200, '15/10/2026', PURCHASE), {
        gaps, ...(said ? { decisions: { stock_difference: said }, answered: { cutoff_date: null, new_periods: [], periods: [], groups: [], difference_account } } : {}),
      }).pending;

    it('aceptada en una cuenta, otra pendiente sin diferencia no la invalida; otro monto u otra cuenta, sí', () => {
      expect(short([gap('1435', 300)])).toMatchObject({ options: [{ value: 'accept:100.00' }], details: { account: '1435' } });
      expect(short([gap('1435', 300), gap('1105', 0)], 'accept:100.00', '1435')).toBeNull();
      expect(short([gap('1435', 250), gap('1105', 0)], 'accept:100.00', '1435')?.kind).toBe('stock_difference');
      expect(short([gap('1435', 200), gap('1105', 100)], 'accept:100.00', '1435')).toMatchObject({ kind: 'stock_difference', details: { account: '1105' } });
    });

    it('una sola cuenta: se nombra solo si no es la que se usa hoy', () => {
      expect(short([gap('1435', 300)])!.message).not.toContain('en la cuenta');
      expect(short([gap('1105', 300)])!.message).toContain('$300 menos en la cuenta 1105');
    });

    it('lo que falta en una cuenta no se compensa con lo que sobra en otra, y cada una dice su importación', () => {
      const card_ = short([gap('1435', 300, 12), gap('1105', -100, 15)])!;
      expect(card_.details).toMatchObject({ missing: '100.00', accounts: [{ account: '1435', missing: '100.00', run_number: 12 }, { account: '1105', missing: '-100.00', run_number: 15 }] });
      expect(card_.message).toMatch(/^Las importaciones #12 y #15 revirtieron .*\$100 menos en la cuenta 1435 \(importación #12\) y \$100 más en la cuenta 1105 \(importación #15\)/);
    });
  });

  it('Q3 y N3: los avisos salen sin tarjeta, con cuentas y valor', () => {
    const elsewhere = { count: 2, accounts: [{ code: '199505', name: 'Partidas por clasificar', amount: D(400) }] };
    const p = plan(pair('CE-1', 10), { elsewhere });
    expect(p.cards).toEqual([]);
    expect(notice(p, 'initial_stock_elsewhere')).toEqual([expect.stringMatching(/2 cargas iniciales.*\$400.*199505 Partidas por clasificar.*Contabilidad/)]);
    // For who may not read entries: what happens and what to do, without accounts nor values.
    const { general } = p.notices.find((n) => n.key === 'imports.notice.initial_stock_elsewhere')!.params!;
    expect(general).toMatch(/^2 cargas iniciales.*Contabilidad → Asientos/);
    expect(general).not.toMatch(/\$|400|199505|clasificar/);
    const other = pair('FC-1', 90, '15/10/2026', ['140505', '220505']);
    const accounts = new Map([...PLAN, account('140505', { name: 'Materias primas' })].map((a) => [a.code, a]));
    expect(notice(plan(other, { accounts, counted_prefix: '1435' }), 'inventory_other_accounts')).toEqual([expect.stringContaining('140505 Materias primas ($90)')]);
    // Without an initial stock in the books there is nothing to count twice.
    expect(notice(plan(other, { accounts, counted_prefix: null }), 'inventory_other_accounts')).toEqual([]);
  });

  it('N4: nombra los repetidos; «Excluirlos» los deja por fuera y «Cargarlos otra vez» vale solo para los que nombró', () => {
    const file = [...pair('CE-1', 100), ...pair('CE-2', 200)];
    const input = { rows: rows(file), accounts: new Map(PLAN.map((a) => [a.code, a])), decisions: {}, stock: NO_STOCK, not_ready: [] } as unknown as JournalPlanInput;
    const [first] = journalCandidates(input);
    expect(first).toMatchObject({ voucher: expect.any(String), date: '2026-10-15', total: '100.00' });
    const repeated = new Map([[first.id, { entry_number: 'AE-7', run_number: 3 }]]);
    const p = plan(file, { repeated });
    expect(p.pending).toMatchObject({ kind: 'journal_repeated', message: expect.stringContaining('CE-1 (AE-7, importación #3)') });
    const out = plan(file, { repeated, decisions: { journal_repeated: 'exclude' } });
    expect([out.pending, out.entries.map((e) => e.reference), messagesOf(out, 1)[0]]).toEqual([null, ['CE-2'], expect.stringContaining('AE-7')]);
    const loading = (value: string) => plan(file, { repeated, decisions: { journal_repeated: value }, answered: { cutoff_date: null, new_periods: [], periods: [], groups: [] } });
    const again = p.pending!.options[1].value;
    expect(again).toMatch(/^load_anyway:[0-9a-f]{12}$/);
    expect([loading(again).pending, loading(again).entries.length]).toEqual([null, 2]);
    // Neither another mark, nor none, nor «Excluirlo» for one that arrives at the load.
    expect(['load_anyway:000000000000', 'load_anyway', 'exclude'].map((value) => loading(value).pending?.kind)).toEqual(Array(3).fill('journal_repeated'));
  });

  it('saldos a favor ya cargados (u6-09): la misma pregunta por su cuenta exacta, con su nombre', () => {
    const portfolio = [{ prefix: '280505', accounts: ['280505'], label: 'Saldos a favor de clientes', until: '2026-10-15', amount: D(100), side: 'credit' as const, advances: 'wallets' as const }];
    const p = plan(pair('RC', 100, '15/10/2026', ['110505', '280505']), { portfolio });
    expect(p.pending).toMatchObject({ kind: 'portfolio_overlap', details: { count: 1, accounts: [{ account: '280505', portfolio: '100.00' }] } });
    expect(p.pending!.message).toContain('Ya cargaste saldos a favor de clientes con su asiento');
    // Another advance of the same group is not of these customers.
    expect(plan(pair('RC', 100, '15/10/2026', ['110505', '280510']), { portfolio }).pending).toBeNull();
  });

  it('saldos a favor en otra cuenta del mismo grupo: el aviso habla de tus saldos a favor, no de tu cartera', () => {
    const portfolio = [{ prefix: '2805', accounts: ['280510'], label: 'Saldos a favor de clientes', until: '2026-10-15', amount: D(100), side: 'credit' as const, advances: 'wallets' as const }];
    const { message } = plan(pair('RC', 100, '15/10/2026', ['110505', '280505']), { portfolio }).pending!;
    expect(message).toContain('Tus asientos usan la cuenta 280505 y tus saldos a favor la 280510');
    expect(message).not.toContain('tu cartera');
  });

  it('cartera ya cargada: pregunta por los asientos hasta su corte que mueven esa cuenta; otro valor vuelve a preguntar', () => {
    const portfolio = [{ prefix: '1305', accounts: ['130505'], label: 'Cuentas por cobrar', until: '2026-10-15', amount: D(100), side: 'debit' as const, advances: null }];
    const file = [...pair('SI', 100, '15/10/2026', ['130505', '310505']), ...pair('VTA', 40, '16/10/2026', ['130505', '110505']), ...pair('CE', 5)];
    const p = plan(file, { portfolio });
    expect(p.pending).toMatchObject({ kind: 'portfolio_overlap', details: { count: 1, accounts: [{ account: '1305', portfolio: '100.00', entries: '100.00' }] } });
    expect(p.pending!.options.map((o) => o.value)).toEqual(['exclude', 'load:1305=100.00/100.00']);
    expect(p.pending!.message).not.toContain('Tus asientos usan');
    expect(plan(file, { portfolio: [{ ...portfolio[0], accounts: ['130510'] }] }).pending!.message).toContain('Tus asientos usan la cuenta 130505 y tu cartera la 130510');
    const answered = (value: string) => plan(file, { portfolio, decisions: { portfolio_overlap: value } });
    expect([answered('exclude').pending, answered('exclude').entries.map((e) => e.reference)]).toEqual([null, ['VTA', 'CE']]);
    expect([answered('load:1305=100.00/100.00').pending, answered('load:1305=100.00/100.00').entries.length]).toEqual([null, 3]);
    // Another value of the entries, or of the portfolio.
    expect(['load:1305=90.00/100.00', 'load:1305=100.00/90.00', 'load:'].map((value) => answered(value).pending?.kind)).toEqual(Array(3).fill('portfolio_overlap'));
    expect(plan(pair('CE', 5), { portfolio }).cards).toEqual([]);
  });
});

describe('la tarjeta de cargas iniciales dice si la persona puede anular (u5-44)', () => {
  const groups: InitialStockGroup[] = [
    { key: 'r1s1', label: 'Importación #1', store_name: 'Centro', from: '2026-12-20', to: '2026-12-20', count: 1, amounts: [{ date: '2026-12-20', net: D(100) }], blocks: [] },
  ];
  const stock: InitialStockInput = { prefix: '1435', groups, books: [{ date: '2026-12-20', net: D(100) }], opening: [] };

  it.each([true, false])('can_void = %s, también cuando no se sugiere ninguna', (may_void) => {
    const p = plan(pair('FC-1', 100, '15/10/2026', ['143505', '220505']), { stock, may_void });
    const { groups: listed, can_void } = card(p, 'auto_entries_overlap').details as { groups: { selected: boolean }[]; can_void: boolean };
    expect([listed.map((g) => g.selected), can_void]).toEqual([[false], may_void]);
  });
});

describe('u3-11 · asientos históricos, reglas de §6.5', () => {
  describe('agrupar y cuadrar', () => {
    it('«Cargar 1.204 asientos cuadrados y descargar los 3 descuadrados»: los 3 quedan completos con su motivo', () => {
      const file = Array.from({ length: 1_204 }, (_, i) => pair(`CE-${i}`, 100 + i)).flat();
      for (const n of [1, 2, 3]) file.push(line(`X-${n}`, '510506', 100), line(`X-${n}`, '110505', null, 90));
      const p = plan(file);
      expect(p.entries).toHaveLength(1_204);
      expect(p.notices[0].params).toMatchObject({ entries: '1.204', excluded: '3', message: 'Cargar 1.204 asientos cuadrados y descargar los 3 descuadrados' });
      expect(codes(p)).toEqual(['unbalanced', 'unbalanced', 'unbalanced']);
      const left = [...p.rows.values()].filter((r) => r.action === 'skip');
      expect(left).toHaveLength(6);
      expect(left.every((r) => r.issues.length === 1 && r.issues[0].code === 'unbalanced')).toBe(true);
      expect(left[0].issues[0].message).toBe('X-1: no cuadra: débitos 100, créditos 90, diferencia 10. El asiento completo no se carga.');
      expect(p.rows.size).toBe(file.length);
      expect(p.pending).toBeNull();
    });

    it('cada asiento cuadra por separado: dos que se compensan entre sí no cargan', () => {
      const p = plan([line('A', '510506', 100), line('A', '110505', null, 60), line('B', '510506', 60), line('B', '110505', null, 100)]);
      expect(codes(p)).toEqual(['unbalanced', 'unbalanced']);
    });

    it('el número original queda en la descripción, con su tipo si viene aparte', () => {
      const [entry] = plan([
        { ...line('123', '510506', 50), voucher_type: 'CE', description: 'Papelería' },
        { ...line('123', '110505', null, 50), voucher_type: 'CE' },
      ]).entries;
      expect(entry).toMatchObject({ reference: 'CE-123', description: 'Origen: CE-123 · Papelería', date: '2026-10-15', period_id: 10 });
    });

    it('el tipo numérico no se confunde con el comienzo del número', () => {
      const typed = (type: string, number: string, amount: number): Data[] => pair(number, amount).map((d) => ({ ...d, voucher_type: type }));
      const p = plan([...typed('1', '100', 10), ...typed('10', '100', 20), ...typed('CE', 'CE-7', 30), ...typed('CE', 'CE8', 40)]);
      expect(p.entries.map((e) => [e.reference, e.debits.toNumber()])).toEqual([['1-100', 10], ['10-100', 20], ['CE-7', 30], ['CE8', 40]]);
    });

    it('un comprobante con varias fechas es un asiento por fecha si cada una cuadra; si no, no carga', () => {
      const split = plan([...pair('N-1', 100, '15/09/2026'), ...pair('N-1', 40, '15/10/2026')]);
      expect(split.entries.map((e) => [e.date, e.period_id, e.debits.toNumber()])).toEqual([['2026-09-15', 9, 100], ['2026-10-15', 10, 40]]);
      const mixed = plan([line('N-1', '510506', 100, null, '15/09/2026'), line('N-1', '110505', null, 100, '15/10/2026')]);
      expect(codes(mixed)).toEqual(['unbalanced']);
      expect(messagesOf(mixed, 1)[0]).toContain('trae 2 fechas y no cuadra en cada una');
    });

    it('una línea sin fecha usa la única que tiene su comprobante; sin ninguna, el asiento no carga', () => {
      expect(plan([line('N-1', '510506', 10), line('N-1', '110505', null, 10, '')]).entries).toHaveLength(1);
      expect(codes(plan([line('N-1', '510506', 10, null, ''), line('N-1', '110505', null, 10, '')]))).toEqual(['invalid_date']);
    });

    it('el mismo número en dos años son dos comprobantes: si uno no cuadra, el otro carga (u5-32)', () => {
      const p = plan(
        [line('CE-1', '510506', 100, null, '10/10/2025'), line('CE-1', '110505', null, 90, '10/10/2025'), ...pair('CE-1', 50, '15/10/2026')],
        { decisions: { period: 'create' } },
      );
      expect(p.entries.map((e) => [e.reference, e.date, e.debits.toNumber()])).toEqual([['CE-1', '2026-10-15', 50]]);
      expect(codes(p)).toEqual(['unbalanced']);
      expect(messagesOf(p, 1)).toEqual(['CE-1: en 2025, no cuadra: débitos 100, créditos 90, diferencia 10. El asiento completo no se carga.']);
      expect([...p.rows.values()].map((r) => r.action)).toEqual(['skip', 'skip', 'create', 'create']);
      // One that crosses the year and only balances as a whole is still one, with one reason.
      const crossing = plan([line('CE-2', '510506', 10, null, '31/12/2025'), line('CE-2', '110505', null, 10, '01/01/2026')]);
      expect(crossing.excluded).toEqual([expect.objectContaining({ code: 'unbalanced', message: 'trae 2 fechas y no cuadra en cada una' })]);
    });

    it('una línea sin fecha en un número de 2025 y 2026 deja por fuera los dos, y lo dice en las filas de ambos (u5-33)', () => {
      const p = plan([...pair('CE-1', 100, '15/10/2025'), ...pair('CE-1', 50), line('CE-1', '510506', 5, null, ''), ...pair('CE-2', 7)]);
      expect([...p.rows.values()].map((r) => r.action)).toEqual([...Array(5).fill('skip'), 'create', 'create']);
      for (const row of [1, 2, 3, 4, 5]) expect(messagesOf(p, row)).toEqual([expect.stringContaining('viene en 2025 y 2026')]);
    });

    it('sin filas sueltas que la persona excluyó, el comprobante sigue cuadrando: lo dice y carga (u5-32)', () => {
      const out = rows([...pair('CE-1', 100), ...pair('CE-1', 30), ...pair('CE-2', 5), ...pair('CE-1', 9, '15/10/2025')]);
      const excluded_rows = [out[2], out[3], out[6], out[7]];
      const p = plan([], { rows: [out[0], out[1], out[4], out[5]], excluded_rows });
      expect(p.entries.map((e) => [e.reference, e.debits.toNumber()])).toEqual([['CE-1', 100], ['CE-2', 5]]);
      const said = (row: number) => p.rows.get(row)!.issues.filter((i) => i.code === 'voucher_rows_left_out').map((i) => i.message);
      // The CE-1 of 2025 stayed out whole: it is another voucher.
      expect(said(1)).toEqual(['CE-1: dejaste por fuera 2 filas de este comprobante (débitos 30, créditos 30). Sin ellas sigue cuadrando: el asiento se carga sin esas líneas.']);
      expect([said(2), said(5)]).toEqual([[], []]);
      // A loose line of another day too: without it the voucher balances.
      const loose = rows([...pair('CE-3', 10), line('CE-3', '110505', 7, null, '16/10/2026')]);
      expect(plan([], { rows: loose.slice(0, 2), excluded_rows: loose.slice(2) }).rows.get(1)!.issues.map((i) => i.code)).toContain('voucher_rows_left_out');
    });

    it('todas las líneas de un comprobante van en el mismo grupo de carga, aunque estén separadas', () => {
      const [a, , b] = rows([...pair('CE-1', 10), line('ce-1', '110505', null, 5)]);
      expect(journalGroupKey(a)).toBe(journalGroupKey(b));
    });

    it('sin número de comprobante, el mismo NIT escrito de dos formas es un solo asiento (u5-32)', () => {
      const of = (third_party_tax_id: string) => ({ third_party_tax_id });
      const same = plan([line(null, '510506', 100, null, '15/10/2026', of('900123456-8')), line(null, '110505', null, 100, '15/10/2026', of('900.123.456'))]);
      expect([same.excluded, card(same, 'journal_grouping').message]).toEqual([[], expect.stringContaining('1 asiento')]);
      const other = plan([line(null, '510506', 100, null, '15/10/2026', of('900123456-8')), line(null, '110505', null, 100, '15/10/2026', of('800200300'))]);
      expect(codes(other)).toEqual(['unbalanced', 'unbalanced']);
    });

    it('sin número de comprobante: se juntan por fecha, documento y tercero, y la persona lo confirma', () => {
      const file = [...pair(null, 100), ...pair(null, 30, '16/10/2026'), ...pair('CE-1', 5)];
      const p = plan(file);
      expect(p.pending?.kind).toBe('journal_grouping');
      expect(card(p, 'journal_grouping').message).toContain('2 asientos');
      expect(plan(file, { decisions: { journal_grouping: 'group' } })).toMatchObject({ pending: null, entries: [{}, {}, {}] });
      const out = plan(file, { decisions: { journal_grouping: 'exclude' } });
      expect([out.entries.length, codes(out)]).toEqual([1, ['excluded_by_decision', 'excluded_by_decision']]);
    });

    it('filas de total y líneas en cero: no se contabilizan y lo dicen', () => {
      const p = plan([...pair('CE-1', 100), line('CE-1', '130505', 0), { account_code: 'Total general', debit: 100, credit: 100 }]);
      expect(p.entries[0].lines).toHaveLength(2);
      expect([p.rows.get(3), p.rows.get(4)].map((r) => [r!.action, r!.issues[0].code])).toEqual([['skip', 'zero_balance'], ['skip', 'total_row']]);
    });
  });

  describe('lo que deja un asiento completo por fuera', () => {
    it.each<[string, Data[], string]>([
      ['cuenta que no está en el plan', pair('A', 10, undefined, ['519999', '110505']), 'account_missing'],
      ['cuenta inactiva', pair('A', 10, undefined, ['510506', '111005']), 'account_not_postable'],
      ['cuenta de grupo', pair('A', 10, undefined, ['1435', '110505']), 'account_not_postable'],
      ['valor negativo', [line('A', '510506', -10), line('A', '110505', null, -10)], 'invalid_amount'],
      ['débito y crédito en la misma línea', [line('A', '510506', 10, 10)], 'invalid_amount'],
      ['todo en cero', [line('A', '510506', 0), line('A', '110505', null, 0)], 'empty_entry'],
      ['más de 9.999.999.999,99', pair('A', 10_000_000_000), 'amount_too_big'],
      ['fecha que no es fecha', pair('A', 10, 'ayer'), 'invalid_date'],
      ['documento de tercero de 51 caracteres', [line('A', '510506', 10, null, undefined, { third_party_tax_id: '1'.repeat(51) }), line('A', '110505', null, 10)], 'third_party_too_long'],
    ])('%s', (_name, file, code) => {
      const p = plan([...file, ...pair('BIEN', 5)]);
      expect(codes(p)).toEqual([code]);
      expect(p.entries.map((e) => e.reference)).toEqual(['BIEN']);
      expect([...p.rows.values()].slice(0, file.length).every((r) => r.action === 'skip' && r.issues[0].code === code)).toBe(true);
    });

    it('5.000 líneas cargan en un asiento; 5.001 no', () => {
      const wide = (n: number) => [...Array.from({ length: n - 1 }, () => line('G', '510506', 1)), line('G', '110505', null, n - 1)];
      expect(plan(wide(JOURNAL_MAX_LINES)).entries[0].lines).toHaveLength(5_000);
      expect(codes(plan(wide(JOURNAL_MAX_LINES + 1)))).toEqual(['too_many_lines']);
    });

    it('periodo cerrado, año con cierre y declaración presentada: solo salen los asientos de esa fecha', () => {
      const file = [...pair('SEP', 10, '15/09/2026'), ...pair('OCT', 20)];
      const base = { periods: OPEN, locked_years: new Set<number>(), declarations: [] };
      const seen = (calendar: object) => {
        const p = plan(file, { calendar: { ...base, ...calendar } as JournalPlanInput['calendar'] });
        return [codes(p), p.entries.map((e) => e.reference)];
      };
      expect(seen({ periods: [{ ...OPEN[0], status: 'closed' }, OPEN[1]] })).toEqual([['period_closed'], ['OCT']]);
      expect(seen({ locked_years: new Set([2026]) })).toEqual([['period_closed', 'period_closed'], []]);
      expect(seen({ declarations: [{ start: '2026-09-01', end: '2026-09-30', label: 'IVA septiembre' }] })).toEqual([['declaration_presented'], ['OCT']]);
    });

    it('`puc_seed = exclude`: ninguna fila carga y cada una dice por qué', () => {
      const p = plan(pair('A', 10), { accounting_excluded: true });
      expect(p).toMatchObject({ entries: [], cards: [], pending: null });
      expect([messagesOf(p, 1), messagesOf(p, 2)]).toEqual(Array(2).fill(['No se carga: elegiste no cargar las tablas contables de esta importación.']));
    });
  });

  describe('tarjetas', () => {
    it('contabilidad sin preparar: `fiscal_not_ready` bloquea y dice qué falta', () => {
      const p = plan(pair('A', 10), { not_ready: [{ code: 'CHART_OF_ACCOUNTS', message: 'Carga el plan de cuentas.' }] });
      expect(p.pending).toMatchObject({ kind: 'fiscal_not_ready', options: [], details: { missing: ['Carga el plan de cuentas.'] } });
    });

    it('periodos que no existen: una sola tarjeta con la lista; excluirlos deja solo esos por fuera', () => {
      const file = [...pair('JUL', 10, '01/07/2026'), ...pair('AGO', 10, '31/08/2026'), ...pair('OCT', 10)];
      const p = plan(file);
      expect(kinds(p)).toEqual(['period']);
      expect(card(p, 'period').message).toContain('Se crearán 2 periodos abiertos: Julio 2026, Agosto 2026');
      expect(plan(file, { decisions: { period: 'create' } })).toMatchObject({ pending: null, create_periods: [{ name: 'Julio 2026' }, { name: 'Agosto 2026' }] });
      const out = plan(file, { decisions: { period: 'exclude' } });
      expect([codes(out), out.create_periods, out.entries.length]).toEqual([['period_missing', 'period_missing'], [], 1]);
    });

    it('al cargar, un periodo que la tarjeta no mostró vuelve a preguntar y no se crea ninguno', () => {
      const file = [...pair('JUL', 10, '01/07/2026'), ...pair('AGO', 10, '01/08/2026')];
      const load = (new_periods: string[]) =>
        plan(file, { decisions: { period: 'create' }, answered: { cutoff_date: null, new_periods, periods: [], groups: [] } });
      expect(load(['Julio 2026'])).toMatchObject({ pending: { kind: 'period' }, create_periods: [] });
      expect(load(['Julio 2026', 'Agosto 2026'])).toMatchObject({ pending: null, create_periods: [{ name: 'Julio 2026' }, { name: 'Agosto 2026' }] });
    });

    it('sin permiso para crear periodos no se ofrece: el asiento queda por fuera y lo dice', () => {
      const p = plan(pair('JUL', 10, '01/07/2026'), { may_create: false });
      expect(p.cards).toEqual([]);
      expect(messagesOf(p, 1)[0]).toContain('no tienes permiso para crear el periodo Julio 2026');
    });

    it('anteriores al saldo inicial: excluirlos (recomendada) o cargarlos', () => {
      const file = [...pair('SEP', 10, '30/09/2026'), ...pair('OCT', 10)];
      const p = plan(file, { opening_cutoff: '2026-09-30' });
      expect(p.pending?.kind).toBe('opening_overlap');
      expect(p.entries.map((e) => e.reference)).toEqual(['OCT']);
      expect(codes(p)).toEqual(['opening_overlap']);
      expect(plan(file, { opening_cutoff: '2026-09-30', decisions: { opening_overlap: 'load_anyway' } }).entries).toHaveLength(2);
      // The load finds a later opening than the one the person accepted: it asks again.
      const later = plan(file, { opening_cutoff: '2026-10-31', decisions: { opening_overlap: 'load_anyway' }, answered: { cutoff_date: '2026-09-30', new_periods: [], periods: [], groups: [] } });
      expect(later.pending?.kind).toBe('opening_overlap');
    });

    it('asientos automáticos del mismo periodo: excluir ese periodo o importar igual', () => {
      const autos = [{ period_id: 10, name: 'Octubre 2026', count: 12 }];
      const file = [...pair('SEP', 10, '30/09/2026'), ...pair('OCT', 10)];
      const p = plan(file, { autos });
      expect(card(p, 'auto_entries_overlap')).toMatchObject({
        message: 'En Octubre 2026 Vendix ya contabilizó 12 asientos automáticos',
        options: [{ value: 'exclude' }, { value: 'import_anyway' }],
      });
      expect(plan(file, { autos, decisions: { auto_entries_overlap: 'exclude' } })).toMatchObject({ pending: null, entries: [{ reference: 'SEP' }], excluded: [{ code: 'auto_entries_overlap' }] });
      expect(plan(file, { autos, decisions: { auto_entries_overlap: 'import_anyway' } }).entries).toHaveLength(2);
      const loading = plan(file, { autos, decisions: { auto_entries_overlap: 'import_anyway' }, answered: { cutoff_date: null, new_periods: [], periods: [9], groups: [] } });
      expect(loading.pending?.kind).toBe('auto_entries_overlap');
    });
  });
});

describe('u3-11 · doble conteo con el inventario inicial (§6.5.1)', () => {
  const group = (key: string, amount: number, extra: Partial<InitialStockGroup> = {}): InitialStockGroup => ({
    key, label: `Importación ${key}`, store_name: 'Centro', from: '2026-10-20', to: '2026-10-20', count: 1, amounts: [{ date: '2026-10-20', net: D(amount) }], blocks: [], ...extra,
  });
  const stockOf = (groups: InitialStockGroup[], extra: Partial<InitialStockInput> = {}): InitialStockInput => ({
    prefix: '1435', groups, opening: [], books: groups.flatMap((g) => [...g.amounts]), ...extra,
  });
  const PURCHASE = pair('FC-1', 1_000, '05/10/2026', ['143505', '220505']);
  const REVERT = 'revert=r1s1';
  /** The answer without the print of its figures. */
  const bare = (value: string): string => value.replace(/~[0-9a-f]{12}/, '');
  const values = (p: JournalPlan): string[] => card(p, 'auto_entries_overlap').options.map((o) => o.value);
  const bareValues = (p: JournalPlan): string[] => values(p).map(bare);
  const answered = (groups: string[]) => ({ cutoff_date: null, new_periods: [], periods: [], groups });

  it('compra histórica + carga inicial iguales: revertir la carga deja el inventario contado una vez', () => {
    const p = plan(PURCHASE, { stock: stockOf([group('r1s1', 1_000)]) });
    const asked = card(p, 'auto_entries_overlap');
    expect(asked.options.map((o) => bare(o.value))).toEqual([REVERT, 'keep']);
    expect(asked.details!.comparison).toEqual([{ date: '2026-10-20', historical: '1000.00', loads: '1000.00', difference: '0.00', before: '1000.00', after: '1000.00' }]);
    expect(asked.options[0].description).toContain('coinciden');
    const done = plan(PURCHASE, { stock: stockOf([group('r1s1', 1_000)]), decisions: { auto_entries_overlap: asked.options[0].value } });
    expect(done).toMatchObject({ pending: null, revert_groups: ['r1s1'] });
    // Never a line taken out nor a balancing one.
    expect(done.entries[0].lines).toHaveLength(2);
  });

  it('archivo sin cuentas de inventario: ni tarjeta ni reversiones', () => {
    const p = plan(pair('CE-1', 100), { stock: stockOf([group('r1s1', 1_000)]) });
    expect([p.cards, p.revert_groups]).toEqual([[], []]);
  });

  it('saldos distintos: la diferencia se ve, hay que escribir CARGAR y no aparece una línea de cuadre', () => {
    const stock = stockOf([group('r1s1', 800)]);
    const asked = card(plan(PURCHASE, { stock }), 'auto_entries_overlap');
    expect(bare(asked.options[0].value)).toBe(`${REVERT}!`);
    expect(asked.options[0].description).toContain('diferencia 200, la ajusta tu contador');
    expect(isTypedAutoEntriesChoice(asked.options[0].value)).toBe(true);
    const done = plan(PURCHASE, { stock, decisions: { auto_entries_overlap: asked.options[0].value } });
    expect(done.entries[0].lines.map((l) => l.account_code)).toEqual(['143505', '220505']);
    // Without the figures it accepted, the answer does not hold.
    expect(plan(PURCHASE, { stock, decisions: { auto_entries_overlap: REVERT } }).pending?.kind).toBe('auto_entries_overlap');
  });

  it('CARGAR vale por las cifras que se vieron: otra diferencia, u otra carga en el mismo grupo, vuelve a preguntar', () => {
    const load = (stock: InitialStockInput, value: string) => plan(PURCHASE, { stock, decisions: { auto_entries_overlap: value }, answered: answered(['r1s1']) });
    const seen = stockOf([group('r1s1', 800)]);
    const [value] = values(plan(PURCHASE, { stock: seen }));
    expect(load(seen, value)).toMatchObject({ pending: null, revert_groups: ['r1s1'] });
    expect(load(stockOf([group('r1s1', 700)]), value).pending?.kind).toBe('auto_entries_overlap');
    // Same total with one more load.
    expect(load(stockOf([group('r1s1', 800, { count: 2 })]), value).pending?.kind).toBe('auto_entries_overlap');
    // And in the preview, the card offers the answer with the new figures instead.
    const again = plan(PURCHASE, { stock: stockOf([group('r1s1', 700)]), decisions: { auto_entries_overlap: value } });
    expect(again.pending?.kind).toBe('auto_entries_overlap');
    expect(values(again)).not.toContain(value);
  });

  it('el histórico en dos hojas se compara completo: 700 + 300 contra una carga de 1.000 coinciden', () => {
    const half = pair('FC-1', 700, '05/10/2026', ['143505', '220505']);
    const alone = card(plan(half, { stock: stockOf([group('r1s1', 1_000)]) }), 'auto_entries_overlap');
    expect(bare(alone.options[0].value)).toBe(`${REVERT}!`);
    const siblings = [{ date: '2026-10-06', net: D(300) }];
    const both = card(plan(half, { stock: stockOf([group('r1s1', 1_000)], { siblings, siblings_last: '2026-10-06' }) }), 'auto_entries_overlap');
    expect(bare(both.options[0].value)).toBe(REVERT);
    expect(both.details!.comparison).toEqual([{ date: '2026-10-20', historical: '1000.00', loads: '1000.00', difference: '0.00', before: '1000.00', after: '1000.00' }]);
  });

  it('una hoja que solo saca inventario no queda bloqueada si otra trae las compras', () => {
    const sale = pair('FV-1', 300, '06/10/2026', ['510506', '143505']);
    const siblings = [{ date: '2026-10-05', net: D(1_300) }];
    expect(bareValues(plan(sale, { stock: stockOf([group('r1s1', 1_000)], { siblings }) }))).toEqual([REVERT, 'keep']);
    expect(bareValues(plan(sale, { stock: stockOf([group('r1s1', 1_000)]) }))).toEqual(['keep']);
  });

  it('en contabilidad de la organización, sin permiso para anular no se ofrece revertir ninguna carga, ni la propia', () => {
    const stock = stockOf([group('r1s1', 600), group('r2s2', 400, { foreign: true })]);
    const free = plan(PURCHASE, { stock, shared_stores: 2 });
    expect(bareValues(free)).toEqual(['revert=r1s1+r2s2', 'keep']);
    expect(card(free, 'auto_entries_overlap').message).toContain('Esta contabilidad es de la organización: afecta a 2 tiendas');
    expect(free.notices[0]).toMatchObject({ key: 'imports.notice.organization_accounting', params: { stores: '2' } });
    const denied = plan(PURCHASE, { stock, shared_stores: 2, may_void: false });
    expect(bareValues(denied)).toEqual(['keep']);
    expect(card(denied, 'auto_entries_overlap').message).toMatch(/no tienes permiso para anular asientos de la organización/i);
    const own = plan(PURCHASE, { stock, shared_stores: 2, may_void: false, picked: ['r1s1'] });
    expect(bareValues(own)).toEqual(['keep']);
    // At load, an answer that reached them without the permission does not hold.
    const forced = plan(PURCHASE, { stock, shared_stores: 2, may_void: false, decisions: { auto_entries_overlap: values(free)[0] }, answered: answered(['r1s1', 'r2s2']) });
    expect(forced.pending?.kind).toBe('auto_entries_overlap');
  });

  it('saldo contrario: revertir queda bloqueado y dice por qué', () => {
    const sale = pair('FV-1', 300, '05/10/2026', ['510506', '143505']);
    const asked = card(plan(sale, { stock: stockOf([group('r1s1', 1_000)]) }), 'auto_entries_overlap');
    expect(asked.options.map((o) => o.value)).toEqual(['keep']);
    expect(asked.message).toContain('Revertir la carga inicial dejaría el inventario en −300');
  });

  it('una de las elegidas no se puede revertir: se bloquea la opción completa', () => {
    const blocked = group('r2s1', 500, { blocks: [{ entry_number: 'AE-2026-000007', message: 'el periodo Agosto 2026 está cerrado' }] });
    const asked = card(plan(PURCHASE, { stock: stockOf([group('r1s1', 500), blocked]) }), 'auto_entries_overlap');
    expect(asked.options.map((o) => o.value)).toEqual(['keep']);
    expect(asked.message).toContain('AE-2026-000007 (el periodo Agosto 2026 está cerrado)');
    // Picking only the one that fits brings the card back with its figures; accepting them is the answer.
    const stock = stockOf([group('r1s1', 500), blocked]);
    const picked = plan(PURCHASE, { stock, decisions: { auto_entries_overlap: REVERT } });
    expect(picked.pending?.kind).toBe('auto_entries_overlap');
    expect(bareValues(picked)).toEqual([`${REVERT}!`, 'keep']);
    expect(card(picked, 'auto_entries_overlap')).toMatchObject({ details: { picked: ['r1s1'] }, options: [{ description: expect.stringContaining('diferencia 500') }, {}] });
    // Reopened without an answer, the card still remembers the pick.
    expect(values(plan(PURCHASE, { stock, picked: ['r1s1'] }))).toEqual(values(picked));
    expect(plan(PURCHASE, { stock, picked: ['r1s1'], decisions: { auto_entries_overlap: values(picked)[0] } })).toMatchObject({ pending: null, revert_groups: ['r1s1'] });
  });

  it('vienen marcadas las cargas hasta el fin del mes siguiente al último asiento; las demás no', () => {
    expect([endOfNextMonth('2026-10-05'), endOfNextMonth('2026-12-31'), endOfNextMonth('2027-01-31')]).toEqual(['2026-11-30', '2027-01-31', '2027-02-28']);
    const late = group('r2s1', 90, { from: '2026-12-01', to: '2026-12-01', amounts: [{ date: '2026-12-01', net: D(90) }] });
    const asked = card(plan(PURCHASE, { stock: stockOf([group('r1s1', 1_000), late]) }), 'auto_entries_overlap');
    expect(bare(asked.options[0].value)).toBe(REVERT);
    expect((asked.details!.groups as { key: string; selected: boolean }[]).map((g) => [g.key, g.selected])).toEqual([['r1s1', true], ['r2s1', false]]);
  });

  it('sin permiso para anular asientos, revertir no se ofrece', () => {
    const asked = card(plan(PURCHASE, { stock: stockOf([group('r1s1', 1_000)]), may_void: false }), 'auto_entries_overlap');
    expect(asked.options.map((o) => o.value)).toEqual(['keep']);
    expect(asked.message).toContain('No tienes permiso para anular asientos');
  });

  it('con asientos automáticos en el mismo mes, la tarjeta pregunta las dos cosas a la vez', () => {
    const file = [...PURCHASE, ...pair('SEP', 100, '05/09/2026', ['143505', '220505'])];
    const asked = card(plan(file, { stock: stockOf([group('r1s1', 1_100)]), autos: [{ period_id: 10, name: 'Octubre 2026', count: 3 }] }), 'auto_entries_overlap');
    expect(asked.options.map((o) => bare(o.value))).toEqual([`exclude;${REVERT}!`, 'exclude;keep', `import_anyway;${REVERT}`, 'import_anyway;keep']);
  });

  it('carga inicial de esta misma importación: su valor se compara al cargar y siempre se confirma', () => {
    const coming = group('r1s1', 0, { coming: true, amounts: [] });
    const asked = card(plan(PURCHASE, { stock: stockOf([coming]) }), 'auto_entries_overlap');
    expect(bare(asked.options[0].value)).toBe(`${REVERT}!`);
    expect(asked.options[0].description).toContain('se compara al cargar');
    // Once loaded, the answer still holds: the history it accepted is the same.
    const load = (file: Data[]) => plan(file, { stock: stockOf([group('r1s1', 1_000, { own: true })]), decisions: { auto_entries_overlap: asked.options[0].value }, answered: answered(['r1s1']) });
    expect(load(PURCHASE)).toMatchObject({ pending: null, revert_groups: ['r1s1'] });
    expect(load(pair('FC-1', 1_100, '05/10/2026', ['143505', '220505'])).pending?.kind).toBe('auto_entries_overlap');
  });

  it('un grupo que la tarjeta no mostró vuelve a frenar la carga', () => {
    const stock = stockOf([group('r1s1', 1_000), group('r2s1', 0)]);
    const value = values(plan(PURCHASE, { stock, picked: ['r1s1'] })).find((v) => bare(v) === REVERT)!;
    const load = (groups: string[]) => plan(PURCHASE, { stock, decisions: { auto_entries_overlap: value }, answered: answered(groups) });
    expect(load(['r1s1']).pending?.kind).toBe('auto_entries_overlap');
    expect(load(['r1s1', 'r2s1'])).toMatchObject({ pending: null, revert_groups: ['r1s1'] });
  });

  it('al cargar, lo que la vista previa dejó por fuera sigue por fuera y no cambia la comparación', () => {
    const file = [...PURCHASE, ...pair('FC-2', 500, '06/10/2026', ['143505', '220505'])];
    const stock = stockOf([group('r1s1', 1_000)]);
    const [value] = values(plan(PURCHASE, { stock }));
    const load = (kept_out?: Set<number>) => plan(file, { stock, decisions: { auto_entries_overlap: value }, answered: answered(['r1s1']), kept_out });
    expect(load(new Set([3, 4]))).toMatchObject({ pending: null, entries: [{ reference: 'FC-1' }], excluded: [{ reference: 'FC-2', code: 'excluded_by_decision' }] });
    expect(load().pending?.kind).toBe('auto_entries_overlap');
  });

  it('el saldo inicial del Importador es parte de lo que dice el histórico', () => {
    const verdict = compareInitialStock([group('r1s1', 1_000)], [{ date: '2026-10-05', inventory: D(400) }], {
      opening: [{ date: '2026-09-30', net: D(600) }],
      books: [{ date: '2026-09-30', net: D(600) }, { date: '2026-10-20', net: D(1_000) }],
    });
    expect(verdict).toMatchObject({ differs: false, blocked: null });
    expect(verdict.days[0].after.toNumber()).toBe(1_000);
  });
});

describe('u3-11 · respuesta de la tarjeta y tamaño', () => {
  it('se lee y se escribe igual; lo que no entiende no vale', () => {
    for (const value of ['exclude', 'import_anyway', 'keep', 'revert=d20261020s4+r1s1', 'exclude;revert=r1s1!', 'revert=r1s1!~0123456789ab', 'exclude;revert=r1s1~0123456789ab', 'import_anyway;keep']) {
      expect(writeAutoEntriesChoice(readAutoEntriesChoice(value)!)).toBe(value);
    }
    for (const value of ['', 'revert=', 'revert=x', 'revert=r1s1+r1s1', 'keep;exclude', 'exclude;exclude', 'revert=r1s1~corta', 'otra', null]) expect(readAutoEntriesChoice(value)).toBeNull();
  });

  it('pide CARGAR lo que cuenta dos veces o deja diferencia; elegir otros grupos solo pide sus cifras', () => {
    const mark = '~0123456789ab';
    expect(['exclude', `revert=r1s1${mark}`, 'import_anyway', 'keep', `revert=r1s1!${mark}`, 'exclude;keep', 'revert=r1s1'].map(isTypedAutoEntriesChoice)).toEqual([false, false, true, true, true, true, false]);
  });

  it('se pueden elegir otros grupos solo si la tarjeta los muestra', () => {
    const options = [{ value: 'revert=r1s1+r2s1~0123456789ab' }, { value: 'keep' }];
    const details = { groups: [{ key: 'r1s1' }, { key: 'r2s1' }] };
    expect(['revert=r2s1', 'revert=r9s1', 'exclude;revert=r2s1', 'revert=r2s1!~0123456789ab'].map((v) => isPickedInitialStock(v, options, details))).toEqual([true, false, false, false]);
  });

  it('una respuesta con meses de cargas a mano cabe en la decisión', async () => {
    const groups = Array.from({ length: 800 }, (_, i) => `d${20_240_101 + i}s${1_000 + (i % 4)}`);
    const value = writeAutoEntriesChoice({ autos: 'exclude', stock: { kind: 'revert', groups, differs: true, mark: '0123456789ab' } });
    expect(value.length).toBeGreaterThan(2_000);
    expect(await validate(plainToInstance(DecideDto, { revision: 1, value }))).toEqual([]);
    expect(await validate(plainToInstance(DecideDto, { revision: 1, value: 'x'.repeat(AUTO_ENTRIES_CHOICE_MAX + 1) }))).toHaveLength(1);
  });

  it('productos e inventario cargan antes que los asientos: al compararlos, su valor ya está en los libros', () => {
    const at = (key: (typeof IMPORT_TARGET_KEYS)[number]) => IMPORT_TARGET_KEYS.indexOf(key);
    expect(Math.max(at('products'), at('inventory_adjustments'))).toBeLessThan(at('journal_entries'));
  });

  it('el botón dice cuántos carga y cuántos descarga', () => {
    expect(summaryOf(1, [])).toBe('Cargar 1 asiento cuadrado');
    expect(summaryOf(2, [{ code: 'unbalanced' }])).toBe('Cargar 2 asientos cuadrados y descargar el descuadrado');
    expect(summaryOf(1_204, [{ code: 'unbalanced' }, { code: 'period_closed' }])).toBe('Cargar 1.204 asientos cuadrados y descargar los 2 que no se cargan');
  });

  it('un comprobante partido en el archivo se carga en una sola página', async () => {
    const target = new JournalEntriesImportTarget({} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
    const tree = await target.previewTree(rows([line('A', '510506', 10), ...pair('B', 5), line('A', '110505', null, 10)]));
    expect(tree.map((g) => g.row_ids)).toEqual([[1, 4], [2, 3]]);
    expect([target.impact(), target.atomicity, target.undo]).toEqual(['high', 'table', 'exact']);
  });
});
