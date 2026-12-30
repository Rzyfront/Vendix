import { Prisma } from '@prisma/client';
import type { ImportStagingRow } from '../../contracts/imports-contract';
import { openingHeaderDate, provisionalPrefix } from './opening-balances.import-target';
import { newlyBrought } from '../import-subledgers-answer';
import {
  OPENING_BALANCES_IMPORT_FIELDS,
  OPENING_SIDE_ISSUE,
  OPENING_VALUES,
  decideOpeningCutoff,
  planOpeningBalance,
  suggestedCutoff,
  type OpeningAccount,
  type OpeningCard,
  type OpeningCutoffInput,
  type OpeningFound,
  type OpeningPlan,
  type OpeningPlanInput,
} from './opening-balances.plan';

/**
 * u3-10 · saldos iniciales: una prueba por fila de §6.7
 * (odd/tasks/importador-universal.md §6.3, §6.7; D9, D16, Q26).
 *
 * Como contador que arranca en Vendix, quiero que el Importador me diga qué
 * está mal en mi balance —y de qué lado— antes de contabilizarlo, para no
 * empezar el año con saldos equivocados.
 *
 * Pasos en pantalla: Importador → subir el balance → revisar avisos y tarjetas
 * → responderlas → «Cargar».
 */

const account = (code: string, extra: Partial<OpeningAccount> = {}): OpeningAccount => {
  const [account_type, nature] = {
    1: ['asset', 'debit'], 2: ['liability', 'credit'], 3: ['equity', 'credit'], 4: ['revenue', 'credit'], 5: ['expense', 'debit'],
    6: ['expense', 'debit'], 7: ['expense', 'debit'],
  }[code[0]] as [string, 'debit' | 'credit'];
  return { id: Number(code), code, name: `Cuenta ${code}`, account_type, nature, accepts_entries: code.length >= 6, is_active: true, ...extra };
};
const PLAN = ['1', '11', '1105', '110505', '1110', '111005', '130505', '143505', '152405', '220505', '250505', '310505', '370505', '413505', '510506', '613505'].map((c) => account(c));
PLAN.push(account('159205', { nature: 'credit' }), account('240804', { nature: 'debit' }));

const OPEN_CUTOFF = { date: '2026-12-31', period_id: 7, create: null, error: null, card: null };
type Data = Record<string, unknown>;

const rows = (data: Data[]): ImportStagingRow[] =>
  data.map((d, i) => ({ id: i + 1, table_id: '1', row_ref: `1:s1:${i + 1}`, row_number: i + 1, data: d, action: 'create', status: 'valid', issues: [] }) as unknown as ImportStagingRow);
const plan = (data: Data[], extra: Partial<OpeningPlanInput> = {}): OpeningPlan =>
  planOpeningBalance({
    rows: rows(data),
    accounts: new Map(PLAN.map((a) => [a.code, a])),
    decisions: {},
    cutoff: OPEN_CUTOFF,
    equity: { account: { code: '370505', name: 'Utilidades acumuladas' }, configured_code: '370505' },
    openings: [],
    overlap_count: 0,
    repeated_table: false,
    accounting_excluded: false,
    not_ready: [],
    has: { stock: true, receivables: true, payables: true },
    ...extra,
  });
const dc = (account_code: string, debit: unknown, credit: unknown = null): Data => ({ account_code, debit, credit });
const card = (p: OpeningPlan, kind: string): OpeningCard | undefined => p.cards.find((c) => c.kind === kind);
const messages = (p: OpeningPlan, severity?: string): string[] =>
  [...p.rows.values()].flatMap((r) => r.issues.filter((i) => i.code !== OPENING_SIDE_ISSUE && (!severity || i.severity === severity)).map((i) => i.message));
/** «Se carga al débito…» of each row, `null` when it says nothing. */
const sides = (p: OpeningPlan) => [...p.rows.values()].map((r) => r.issues.find((i) => i.code === OPENING_SIDE_ISSUE)?.message ?? null);
const lines = (p: OpeningPlan) => p.lines.map((l) => [l.account_code, l.debit.toNumber(), l.credit.toNumber()]);
const actions = (p: OpeningPlan) => [...p.rows.values()].map((r) => r.action);

const SQUARE = [dc('110505', '1.000.000'), dc('220505', null, '400.000'), dc('310505', null, '600.000')];

describe('u3-10 · saldos iniciales, reglas de §6.7', () => {
  describe('formatos', () => {
    it('(a) débito y crédito: carga cada saldo en su lado, sin tarjetas', () => {
      const p = plan(SQUARE);
      expect(lines(p)).toEqual([['110505', 1_000_000, 0], ['220505', 0, 400_000], ['310505', 0, 600_000]]);
      expect([p.cards, p.pending, p.table_errors, messages(p)]).toEqual([[], null, [], []]);
    });

    it('débito y crédito a la vez en una fila: error de esa fila', () => {
      const p = plan([dc('110505', 100, 30), dc('310505', null, 70)]);
      expect(messages(p, 'error')).toEqual([expect.stringContaining('trae débito y crédito a la vez')]);
      expect(actions(p)).toEqual(['error', 'create']);
    });

    it('(b) una sola convención cuadra: se usa y se dice cuál', () => {
      const p = plan([{ account_code: '110505', final_balance: 100 }, { account_code: '220505', final_balance: -40 }, { account_code: '310505', final_balance: -60 }]);
      expect(lines(p)).toEqual([['110505', 100, 0], ['220505', 0, 40], ['310505', 0, 60]]);
      expect(messages(p)).toEqual(['Interpretamos el signo como: positivo es débito y negativo es crédito']);
      const natural = plan([{ account_code: '110505', final_balance: 100 }, { account_code: '220505', final_balance: 40 }, { account_code: '310505', final_balance: 60 }]);
      expect(lines(natural)).toEqual(lines(p));
      expect(messages(natural)).toEqual(['Interpretamos el signo como: positivo es el lado normal de cada cuenta']);
    });

    it('(b) ninguna o las dos cuadran: tarjeta `balance_sign` con el cuadre de cada opción', () => {
      const file = [{ account_code: '110505', final_balance: 100 }, { account_code: '220505', final_balance: 40 }];
      const p = plan(file);
      expect(p.pending?.kind).toBe('balance_sign');
      expect(card(p, 'balance_sign')?.options.map((o) => o.description)).toEqual([
        'Débitos 140 · Créditos 0 · Diferencia 140',
        'Débitos 100 · Créditos 40 · Diferencia 60',
      ]);
      expect(p.lines).toEqual([]);
      expect(lines(plan(file, { decisions: { balance_sign: 'nature' } })).slice(0, 2)).toEqual([['110505', 100, 0], ['220505', 0, 40]]);
    });

    it('(c) saldo con naturaleza: el lado del archivo manda; 1110 y 1592 contrarios se avisan y se confirman', () => {
      const file = [
        { account_code: '111005', final_balance: 50, nature: 'Crédito' },
        { account_code: '159205', final_balance: 20, nature: 'D' },
        { account_code: '110505', final_balance: 30, nature: 'Débito' },
      ];
      const p = plan(file);
      expect(messages(p, 'warning').filter((m) => m.startsWith('Revisa'))).toEqual(['Revisa el lado: 111005 suele tener saldo débito', 'Revisa el lado: 159205 suele tener saldo crédito']);
      const sides = card(p, 'balance_sign')!;
      expect(sides.options).toEqual([expect.objectContaining({ label: 'Los lados están bien' })]);
      expect(p.pending?.kind).toBe('balance_sign');
      const ok = plan(file, { decisions: { balance_sign: sides.options[0].value } });
      expect(ok.pending).toBeNull();
      expect(lines(ok)).toEqual([['111005', 0, 50], ['159205', 20, 0], ['110505', 30, 0]]);
      // Another account on the wrong side asks again.
      const other = plan([...file, { account_code: '130505', final_balance: 0.01, nature: 'C' }], { decisions: { balance_sign: sides.options[0].value } });
      expect(other.pending?.kind).toBe('balance_sign');
    });

    it('(d) 4 columnas: carga el saldo FINAL y marca la cuenta que no cuadra', () => {
      const four = (code: string, previous: number, debit: number, credit: number, final: number) => ({ account_code: code, previous_balance: previous, debit, credit, final_balance: final });
      const good = plan([four('110505', 1000, 300, 200, 1100), four('220505', -1000, 200, 300, -1100)]);
      expect(lines(good)).toEqual([['110505', 1100, 0], ['220505', 0, 1100]]);
      const bad = plan([four('110505', 1000, 300, 200, 1150), four('220505', -1000, 200, 350, -1150)]);
      expect(messages(bad, 'error')).toEqual(['La cuenta 110505 no cuadra: 1.000 + 300 − 200 ≠ 1.150']);
      // Credit accounts written on their normal side.
      const natural = plan([four('110505', 1000, 300, 200, 1100), four('220505', 1000, 200, 300, 1100)]);
      expect(lines(natural)).toEqual([['110505', 1100, 0], ['220505', 0, 1100]]);
      expect(messages(natural, 'error')).toEqual([]);
    });

    it('(d) sobregiro de 1110: se carga al crédito y se avisa', () => {
      const p = plan([
        { account_code: '111005', previous_balance: 100, debit: 0, credit: 300, final_balance: -200 },
        { account_code: '110505', previous_balance: 0, debit: 200, credit: 0, final_balance: 200 },
      ]);
      expect(lines(p)).toEqual([['111005', 0, 200], ['110505', 200, 0]]);
      expect(messages(p)).toContain('Revisa el lado: 111005 suele tener saldo débito');
      expect(p.pending).toBeNull();
    });

    it('mapeo ambiguo: tarjeta `balance_columns` y se carga lo que diga la persona', () => {
      const file = [
        { account_code: '110505', debit: 300, credit: 0, final_balance: 1100 },
        { account_code: '310505', debit: 0, credit: 300, final_balance: -1100 },
      ];
      const p = plan(file);
      expect(p.pending).toMatchObject({ kind: 'balance_columns', message: '¿Qué columnas son el saldo al corte?' });
      expect(lines(plan(file, { decisions: { balance_columns: 'final' } }))).toEqual([['110505', 1100, 0], ['310505', 0, 1100]]);
      expect(lines(plan(file, { decisions: { balance_columns: 'debit_credit' } }))).toEqual([['110505', 300, 0], ['310505', 0, 300]]);
    });

    it('240804 (IVA descontable) con naturaleza débito en el plan no se avisa: el lado sale de la cuenta, no de una lista', () => {
      expect(messages(plan([dc('240804', 19), dc('310505', null, 19)]))).toEqual([]);
      expect(messages(plan([dc('110505', 19), dc('240804', null, 19)]))).toEqual(['Revisa el lado: 240804 suele tener saldo débito']);
    });

    it('un valor que no es número es error de su celda, no un cero', () => {
      const p = plan([dc('110505', 'mil pesos'), dc('310505', null, 10)]);
      expect(messages(p, 'error')[0]).toContain('«mil pesos» no es un valor');
    });
  });

  describe('cuentas', () => {
    it('110505 con dos auxiliares en el archivo: solo cargan los auxiliares, «1 fila de total descartada»', () => {
      const accounts = new Map([...PLAN, account('11050501'), account('11050502')].map((a) => [a.code, a.code === '110505' ? { ...a, accepts_entries: false } : a]));
      const p = plan([dc('110505', 100), dc('11050501', 60), dc('11050502', 40), dc('310505', null, 100)], { accounts });
      expect(lines(p).map(([code]) => code)).toEqual(['11050501', '11050502', '310505']);
      expect(messages(p)).toContain('1 fila de total descartada');
      expect(actions(p)).toEqual(['skip', 'create', 'create', 'create']);
    });

    it('los totales de todos los niveles se descartan juntos', () => {
      const p = plan([dc('1', 100), dc('11', 100), dc('1105', 100), dc('110505', 100), dc('310505', null, 100), { account_code: 'TOTAL', debit: 100, credit: 100 }]);
      expect(messages(p)).toContain('Se descartaron 4 filas de totales');
      expect(lines(p)).toHaveLength(2);
    });

    it('balance por tercero: la fila de la cuenta que suma a sus terceros no se carga dos veces', () => {
      const p = plan([
        dc('130505', 100),
        { ...dc('130505', 70), third_party_tax_id: '900123456-7', third_party_name: 'Andina' },
        { ...dc('130505', 30), third_party_tax_id: '10203040' },
        dc('310505', null, 100),
      ]);
      expect(lines(p)).toEqual([['130505', 70, 0], ['130505', 30, 0], ['310505', 0, 100]]);
      expect(p.lines[0]).toMatchObject({ third_party_tax_id: '900123456-7', third_party_name: 'Andina' });
    });

    it('una cuenta con auxiliares activos que el archivo no trae', () => {
      const accounts = new Map([...PLAN, account('11050501')].map((a) => [a.code, a.code === '110505' ? { ...a, accepts_entries: false } : a]));
      expect(messages(plan(SQUARE, { accounts }), 'error')).toEqual(['110505 tiene auxiliares (11050501…): carga el saldo en ellos']);
    });

    it('cuenta mayor, inexistente e inactiva', () => {
      expect(messages(plan([dc('1105', 10), dc('310505', null, 10)], { accounts: new Map([account('1105'), account('310505')].map((a) => [a.code, a])) }), 'error'))
        .toEqual(['La cuenta 1105 no acepta movimiento']);
      const missing = messages(plan([dc('110599', 10), dc('310505', null, 10)]), 'error');
      expect(missing).toEqual([expect.stringMatching(/110599 no está en tu plan.*Crear en el PUC.*Elegir cuenta/)]);
      const accounts = new Map([...PLAN, account('110599', { is_active: false })].map((a) => [a.code, a]));
      expect(messages(plan([dc('110599', 10), dc('310505', null, 10)], { accounts }), 'error')).toEqual([expect.stringContaining('está inactiva')]);
    });

    it('clases 8 y 9: se excluyen con aviso y no entran en el cuadre', () => {
      const p = plan([...SQUARE, dc('830505', 500), dc('930505', null, 500)]);
      expect(lines(p)).toHaveLength(3);
      expect(messages(p)).toContain('2 cuentas de orden (clases 8 y 9) no se cargan');
      expect(p.pending).toBeNull();
    });
  });

  describe('cuentas de resultado (clases 4–7)', () => {
    const FILE = [dc('110505', 500), dc('510506', 300), dc('413505', null, 700), dc('310505', null, 100)];
    const june = { ...OPEN_CUTOFF, date: '2026-06-30' };

    it('abre la tarjeta con el total y el neto; a mitad de año recomienda «tal cual»', () => {
      const p = plan(FILE, { cutoff: june });
      expect(p.pending).toMatchObject({ kind: 'result_accounts', message: 'Tu balance trae cuentas de resultado por $1.000 (neto: utilidad $400)' });
      expect(p.pending!.options.map((o) => o.value)).toEqual(['load', 'fix', 'exclude']);
      const ok = plan(FILE, { cutoff: june, decisions: { result_accounts: 'load' } });
      expect(ok.pending).toBeNull();
      // The importer never adds a result line.
      expect(ok.lines.map((l) => l.row_id)).toEqual([1, 2, 3, 4]);
    });

    it('al 31/12 la opción es otra (confirmación escrita) y la de mitad de año no vale', () => {
      const p = plan(FILE, { decisions: { result_accounts: 'load' } });
      expect(p.pending?.options.map((o) => o.value)).toEqual(['fix', OPENING_VALUES.load_december, 'exclude']);
      expect(p.pending?.options[1].description).toBe('Entiendo que el estado de resultados de diciembre mostrará estos valores.');
      expect(plan(FILE, { decisions: { result_accounts: 'load_december' } }).pending).toBeNull();
    });

    it('excluirlas con neto distinto de cero deja el balance descuadrado y bloquea', () => {
      const p = plan(FILE, { decisions: { result_accounts: 'exclude' } });
      expect(p.pending).toMatchObject({ kind: 'opening_plug', message: 'El balance no cuadra: le faltan $400 al crédito' });
      expect(actions(p)).toEqual(['create', 'skip', 'skip', 'create']);
    });

    it('«Corregir el archivo» deja error en esas filas', () => {
      expect(actions(plan(FILE, { decisions: { result_accounts: 'fix' } }))).toEqual(['create', 'error', 'error', 'create']);
    });
  });

  describe('cuadre (D16)', () => {
    const FILE = [dc('110505', 5000), dc('310505', null, 4000)];

    it('sin confirmar bloquea, dice cuánto falta y de qué lado, sin opción preseleccionada', () => {
      const p = plan(FILE);
      expect(p.pending).toMatchObject({
        kind: 'opening_plug',
        impact: 'high',
        message: 'El balance no cuadra: le faltan $1.000 al crédito',
        details: { debits: '5000.00', credits: '4000.00', difference: '1000.00', missing_side: 'credit', account_code: '370505' },
      });
      expect(p.pending).not.toHaveProperty('suggested');
      expect(p.pending!.options[0].label).toBe('Cuadrar contra Apertura: patrimonio (370505)');
      expect(plan([dc('110505', 4000), dc('310505', null, 5000)]).pending?.message).toBe('El balance no cuadra: le faltan $1.000 al débito');
    });

    it('confirmado: agrega «Cuadre de apertura» por la diferencia, del lado que falta, y queda cuadrado', () => {
      const p = plan(FILE, { decisions: { opening_plug: plan(FILE).pending!.options[0].value } });
      expect(p.lines[2]).toMatchObject({ row_id: null, account_code: '370505', account_id: 370505, description: 'Cuadre de apertura' });
      expect(lines(p)[2]).toEqual(['370505', 0, 1000]);
      expect([p.debits.toNumber(), p.credits.toNumber(), p.pending]).toEqual([5000, 5000, null]);
    });

    it('la cuenta se puede cambiar; si la diferencia cambia, se pregunta otra vez', () => {
      const other = plan(FILE).pending!.options.find((o) => o.label.includes('310505'))!.value;
      expect(lines(plan(FILE, { decisions: { opening_plug: other } }))[2]).toEqual(['310505', 0, 1000]);
      expect(plan([dc('110505', 5000.01), FILE[1]], { decisions: { opening_plug: other } }).pending?.kind).toBe('opening_plug');
    });

    it('sin tolerancia: un centavo también bloquea', () => {
      expect(plan([dc('110505', 100.01), dc('310505', null, 100)]).pending?.message).toContain('$0,01 al crédito');
    });

    it('la llave de apertura no llega a una cuenta que acepte movimiento: error de tabla, sin transitoria', () => {
      const p = plan(FILE, { equity: { account: null, configured_code: '3705' } });
      expect(p.table_errors).toEqual(['El balance no cuadra: le faltan $1.000 al crédito', expect.stringContaining('apunta a 3705')]);
      expect(card(p, 'opening_plug')).toBeUndefined();
      expect(actions(p)).toContain('error');
    });

    it('Q26: el total no puede pasar del máximo de un asiento', () => {
      const p = plan([dc('110505', '10.000.000.000'), dc('310505', null, '10.000.000.000')]);
      expect(p.table_errors).toEqual(['El balance supera el máximo de un asiento (9.999.999.999,99)']);
      expect(plan([dc('110505', '9.999.999.999,99'), dc('310505', null, '9.999.999.999,99')]).table_errors).toEqual([]);
    });
  });

  describe('lo que se ve antes de contabilizar (§6.3)', () => {
    const TOTALS = (debits: string, credits: string, difference: string) => ({ key: 'imports.notice.opening_totals', params: { debits, credits, difference } });

    it('cada fila dice de qué lado queda cuando el archivo no lo escribe; con débito y crédito no hace falta', () => {
      const p = plan([
        { account_code: '110505', final_balance: 1100.5 },
        { account_code: '220505', final_balance: -40 },
        { account_code: '310505', final_balance: '-1.060,50' },
      ]);
      expect(sides(p)).toEqual(['Se carga al débito: $1.100,5', 'Se carga al crédito: $40', 'Se carga al crédito: $1.060,5']);
      expect(p.notices).toEqual([TOTALS('1.100,5', '1.100,5', '0')]);
      const written = plan(SQUARE);
      expect(sides(written)).toEqual([null, null, null]);
      expect(written.notices).toEqual([TOTALS('1.000.000', '1.000.000', '0')]);
    });

    it('descuadrado: la diferencia; confirmado, la línea que agrega Vendix y diferencia 0', () => {
      const file = [dc('110505', 5000), dc('310505', null, 4000)];
      const open = plan(file);
      expect(open.notices).toEqual([TOTALS('5.000', '4.000', '1.000')]);
      const ok = plan(file, { decisions: { opening_plug: open.pending!.options[0].value } });
      expect(ok.notices).toEqual([
        TOTALS('5.000', '5.000', '0'),
        { key: 'imports.notice.opening_plug', params: { line: 'Cuadre de apertura', account: expect.stringMatching(/^370505/), side: 'crédito', amount: '1.000' } },
      ]);
    });

    it('sin saber todavía cómo leer el signo no se muestran totales inventados', () => {
      const p = plan([{ account_code: '110505', final_balance: 100 }, { account_code: '220505', final_balance: 40 }]);
      expect([p.pending?.kind, p.notices, sides(p)]).toEqual(['balance_sign', [], [null, null]]);
    });
  });

  describe('avisos de los otros módulos', () => {
    const FILE = [dc('143505', 10), dc('130505', 10), dc('152405', 10), dc('111005', 10), dc('220505', null, 20), dc('250505', null, 20)];
    const accounts = new Map(PLAN.map((a) => [a.code, a.code === '111005' ? { ...a, bank_linked: true } : a]));

    it('avisan y no bloquean', () => {
      const p = plan(FILE, { accounts, has: { stock: false, receivables: false, payables: false } });
      const said = messages(p).join(' | ');
      for (const part of ['trae inventario (143505', 'Cartera de clientes', 'Cartera de proveedores', 'activos fijos', '111005 está ligada a una cuenta bancaria', 'obligaciones laborales']) {
        expect(said).toContain(part);
      }
      expect([p.pending, p.table_errors, messages(p, 'error')]).toEqual([null, [], []]);
    });

    it('con stock y cartera en la importación o la tienda no se avisa de ellos', () => {
      const said = messages(plan(FILE, { accounts })).join(' | ');
      expect(said).not.toContain('Inventario quedará en 0');
      expect(said).not.toContain('Cartera de');
    });
  });

  describe('lo que ya hay en los libros', () => {
    const found = (extra: Partial<OpeningFound> = {}): OpeningFound => ({
      kind: 'import', entry_id: 41, entry_number: 'AE-2026-000041', entry_date: '2026-12-31', status: 'posted', source_id: 9, account_count: 12, replaceable: true, run_number: 120, ...extra,
    });
    const legacy = found({ kind: 'legacy', entry_id: 5, entry_number: 'AE-2026-000005', source_id: null, account_count: 40, replaceable: undefined });

    it('de otra importación: «Reemplazar» o «Cancelar», con la advertencia de deshacer', () => {
      const p = plan(SQUARE, { openings: [found()], cutoff: { ...OPEN_CUTOFF, date: '2026-11-30' } });
      expect(p.pending).toMatchObject({ kind: 'opening_exists', message: 'Ya tienes saldos iniciales al 31/12/2026 (AE-2026-000041)' });
      expect(p.pending!.options.map((o) => o.value)).toEqual(['replace:41', 'skip']);
      expect(p.pending!.options[0].description).toContain('la entidad quedará sin saldos iniciales: el anterior no se restaura');
      expect(plan(SQUARE, { openings: [found()], decisions: { opening_exists: 'replace:41' } }).pending).toBeNull();
      expect(plan(SQUARE, { openings: [found({ entry_id: 42 })], decisions: { opening_exists: 'replace:41' } }).pending?.kind).toBe('opening_exists');
    });

    it('fuera de la ventana o sin permiso: solo «Cancelar» y qué hacer', () => {
      const p = plan(SQUARE, { openings: [found({ replaceable: false })] });
      expect(p.pending!.options.map((o) => o.value)).toEqual(['skip']);
      expect(p.pending!.message).toContain('Anula el asiento AE-2026-000041 desde Contabilidad → Asientos y vuelve a cargar');
    });

    it('«Cancelar»: ninguna fila carga y no queda nada pendiente', () => {
      const p = plan(SQUARE, { openings: [found()], decisions: { opening_exists: 'skip' } });
      expect([actions(p), p.pending, p.lines]).toEqual([['skip', 'skip', 'skip'], null, []]);
    });

    it('manual o de Vex publicado: «Parece que…» con «Cargar igual»; borrador: solo aviso', () => {
      const p = plan(SQUARE, { openings: [legacy] });
      expect(p.pending!.message).toContain('Parece que ya cargaste saldos iniciales en AE-2026-000005 (40 cuentas, 31/12/2026)');
      expect(p.pending!.options.map((o) => o.value)).toEqual(['skip', 'load_anyway']);
      expect(p.pending!.details).toMatchObject({ entry_ids: [5] });
      const draft = plan(SQUARE, { openings: [{ ...legacy, status: 'draft' }] });
      expect(draft.pending).toBeNull();
      expect(messages(draft)).toEqual([expect.stringContaining('es un borrador de saldos iniciales')]);
    });

    it('reemplazar el de otra importación cuando también hay uno manual: los dos se ven en la tarjeta', () => {
      const p = plan(SQUARE, { openings: [found(), legacy] });
      expect(p.pending!.message).toContain('además de AE-2026-000005');
      expect(p.pending!.details).toMatchObject({ entry_ids: [41, 5] });
    });

    it('con uno manual al lado, la respuesta nombra lo que quedará dos veces y no sirve si aparece otro', () => {
      const [replace] = plan(SQUARE, { openings: [found(), legacy] }).pending!.options;
      expect(replace.value).toMatch(/^replace:41\+[0-9a-f]{8}$/);
      expect(replace.description).toContain('AE-2026-000005 no se toca: sus saldos y los de este archivo quedarán dos veces');
      const answer = { decisions: { opening_exists: replace.value } };
      expect(plan(SQUARE, { openings: [found(), legacy], ...answer }).pending).toBeNull();
      expect(plan(SQUARE, { openings: [found(), legacy, { ...legacy, entry_id: 6 }], ...answer }).pending?.kind).toBe('opening_exists');
      // Answered with the importer's alone, and one appears later.
      expect(plan(SQUARE, { openings: [found(), legacy], decisions: { opening_exists: 'replace:41' } }).pending?.kind).toBe('opening_exists');
    });

    it('otros asientos hasta el corte: `opening_overlap`', () => {
      const p = plan(SQUARE, { overlap_count: 37 });
      expect(p.pending).toMatchObject({ kind: 'opening_overlap', message: 'Ya hay 37 asientos hasta el 31/12/2026; los saldos iniciales se sumarán a ellos' });
      expect(plan(SQUARE, { overlap_count: 37, decisions: { opening_overlap: 'load_anyway' } }).pending).toBeNull();
      expect(actions(plan(SQUARE, { overlap_count: 37, decisions: { opening_overlap: 'skip' } }))).toEqual(['skip', 'skip', 'skip']);
    });

    it('segundo balance en la misma importación: error de tabla', () => {
      const p = plan(SQUARE, { repeated_table: true });
      expect(messages(p, 'error')).toEqual(['Esta importación ya trae un balance de apertura para esta contabilidad']);
    });

    it('`puc_seed = exclude`: ninguna fila carga y cada una dice por qué', () => {
      const p = plan(SQUARE, { accounting_excluded: true, openings: [found()] });
      expect([actions(p), p.cards]).toEqual([['skip', 'skip', 'skip'], []]);
      expect(messages(p)).toEqual(Array(3).fill('No se carga: elegiste no cargar las tablas contables de esta importación.'));
    });

    it('tienda sin PUC: `fiscal_not_ready` sin opciones, y no un error por cada cuenta', () => {
      const p = plan(SQUARE, { accounts: new Map(), not_ready: [{ code: 'CHART_OF_ACCOUNTS', message: 'Carga el plan de cuentas.' }] });
      expect(p.pending).toMatchObject({ kind: 'fiscal_not_ready', options: [], message: 'Antes de cargar contabilidad: Carga el plan de cuentas.', details: { missing: ['Carga el plan de cuentas.'] } });
      expect(messages(p, 'error')).toEqual([]);
    });
  });

  describe('fecha de corte y periodo', () => {
    const january = { id: 1, name: 'Enero 2027', status: 'open', start: '2027-01-01', end: '2027-01-31' };
    const cut = (extra: Partial<OpeningCutoffInput> = {}) =>
      decideOpeningCutoff({ assigned: null, detected: null, chosen: null, periods: [january], locked_years: new Set(), declarations: [], today: '2027-01-15', ...extra });

    it('periodo abierto que la cubre: se usa, sin tarjeta', () => {
      expect(cut({ assigned: '2027-01-31' })).toMatchObject({ date: '2027-01-31', period_id: 1, card: null, error: null });
    });

    it('sin periodo: tarjeta que dice que se crea y que queda', () => {
      const c = cut({ detected: '2026-12-31' });
      expect(c.create).toEqual({ name: 'Diciembre 2026', start_date: '2026-12-01', end_date: '2026-12-31' });
      expect(c.card?.message).toBe('Se creará el periodo Diciembre 2026. Este periodo queda aunque deshagas la importación');
      expect(c.card?.options.map((o) => o.value)).toEqual(['2026-12-31']);
      expect(c.card?.details).toMatchObject({ new_periods: { '2026-12-31': 'Diciembre 2026' } });
    });

    it('sin permiso para crear periodos: dice cuál falta y dónde se crea, y no lo ofrece', () => {
      const c = cut({ detected: '2026-12-31', may_create: false });
      expect([c.create, c.card, c.error]).toEqual([null, null, 'No tienes permiso para crear el periodo Diciembre 2026: pide que lo creen en Contabilidad → Periodos']);
      expect(cut({ may_create: false }).card).toBeNull();
      expect(cut({ detected: '2027-01-31', may_create: false })).toMatchObject({ period_id: 1, error: null });
      expect(cut({ chosen: '2027-01-31', may_create: false }).card?.options.map((o) => o.value)).toEqual(['2027-01-31']);
    });

    it('cerrado, en cierre, declarado o de un año con cierre anual', () => {
      const december = { id: 2, name: 'Diciembre 2026', start: '2026-12-01', end: '2026-12-31' };
      for (const status of ['closed', 'closing']) {
        expect(cut({ assigned: '2026-12-31', periods: [{ ...december, status }] }).error).toBe('El periodo Diciembre 2026 está cerrado');
      }
      expect(cut({ assigned: '2026-12-31', declarations: [{ start: '2026-11-01', end: '2026-12-31', label: 'IVA' }] }).error).toBe('Ya presentaste la declaración de ese periodo (IVA)');
      expect(cut({ assigned: '2026-12-31', locked_years: new Set([2026]) }).error).toContain('ya tiene cierre anual');
    });

    it('sin fecha en el documento: se pregunta, con la del mes anterior al primer periodo abierto por delante', () => {
      expect(suggestedCutoff([january], '2027-06-10')).toBe('2026-12-31');
      expect(suggestedCutoff([], '2027-03-10')).toBe('2027-02-28');
      const c = cut();
      expect([c.date, c.card?.options[0].value]).toEqual(['2026-12-31', '2026-12-31']);
      // Only the dates whose period does not exist yet (u5-04).
      const { new_periods } = cut({ chosen: '2027-01-31' }).card!.details as { new_periods: Record<string, string> };
      expect(new_periods).toMatchObject({ '2026-12-31': 'Diciembre 2026' });
      expect(new_periods).not.toHaveProperty('2027-01-31');
      expect(cut({ chosen: '2026-10-31' })).toMatchObject({ date: '2026-10-31', create: { name: 'Octubre 2026' } });
    });

    it('la fecha escrita en «Datos del documento» manda sobre la detectada', () => {
      const detected = [{ key: 'date', value: '31/12/2026' }];
      expect(openingHeaderDate(detected)).toEqual({ assigned: null, detected: '2026-12-31' });
      expect(openingHeaderDate({ detected, assigned: { date: { value: '2026-11-30' } } })).toEqual({ assigned: '2026-11-30', detected: '2026-12-31' });
      expect(openingHeaderDate({ fields: [{ key: 'corte', value: '30/11/2026' }], assigned: { date: { header_key: 'corte' } } }).assigned).toBe('2026-11-30');
      expect(openingHeaderDate(null)).toEqual({ assigned: null, detected: null });
    });
  });

  it('u5-57 · un «No» se vuelve a preguntar si aparece otro balance o cambia lo que deja; con los mismos a la vista, no', () => {
    const D = (n: number) => new Prisma.Decimal(n);
    const seen = (subject: string | null, live: number | null = null) => ({ stores: [1], subject, left: D(0), live: live === null ? null : D(live) });
    const brought = (...args: Parameters<typeof newlyBrought>) => newlyBrought(...args)?.toNumber() ?? null;
    expect(brought(seen('run'), { subject: 'run', left: null })).toBeNull();
    expect(brought(seen('run'), { subject: 'live:7+run', left: null, live: D(60) })).toBe(60);
    expect(brought(seen('run'), { subject: 'live:7+run', left: null, live: D(0) })).toBeNull();
    expect(brought(seen('live:7+run', 60), { subject: 'live:7+run', left: null, live: D(60) })).toBeNull();
    expect(brought(seen('live:7+run', 60), { subject: 'live:7+run', left: null, live: D(80) })).toBe(80);
    expect(brought(seen('live:7'), { subject: 'live:8', left: D(100) })).toBe(100);
    expect(brought(seen('live:7'), { subject: 'live:8', left: D(0) })).toBeNull();
  });

  it('número provisional por importación y campos sin claves repetidas', () => {
    expect(provisionalPrefix('abc')).toBe('IMP-abc-');
    const keys = OPENING_BALANCES_IMPORT_FIELDS.map((f) => f.key);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
