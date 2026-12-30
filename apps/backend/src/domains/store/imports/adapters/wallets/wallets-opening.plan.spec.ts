import { Prisma } from '@prisma/client';
import type { ImportStagingRow } from '../../contracts/imports-contract';
import type { ExistingWallet, WalletsPlanInput } from './wallets-opening.plan';
import { flowOffMessage, planWallets } from './wallets-opening.plan';

/**
 * u6-09 · reglas de los saldos a favor de clientes
 * (odd/tasks/importador-universal.md §18.6.1, PERLA-O6 a, d y e).
 */

const D = (n: number) => new Prisma.Decimal(n);
const row = (id: number, balance: unknown, party_tax_id: string | null = '52000001', extra: Record<string, unknown> = {}): ImportStagingRow => ({
  id, table_id: '1', row_ref: `1:s1:${id}` as ImportStagingRow['row_ref'], row_number: id, action: 'create', status: 'valid', issues: [], data: { party_tax_id, balance, ...extra },
});
const wallet = (extra: Partial<ExistingWallet> = {}): ExistingWallet => ({ customer_id: 7, balance: D(20_000), is_active: true, opened: null, ...extra });
const plan = (rows: ImportStagingRow[], extra: Partial<WalletsPlanInput> = {}) =>
  planWallets({
    rows,
    parties: [{ id: 7, tax_id: '52000001', names: ['Juan Pérez'] }, { id: 8, tax_id: '52000002', names: ['Ana Ruiz'] }],
    wallets: [],
    decisions: {},
    cutoff: { date: '2026-12-31', period_id: 1, create: null, error: null, card: null },
    accounting_excluded: false,
    posts: true,
    not_ready: [],
    broken_accounts: [],
    ...extra,
  });
const said = (p: ReturnType<typeof plan>, id: number) => [p.rows.get(id)!.action, p.rows.get(id)!.issues.map((i) => i.code)];

describe('u6-09 · plan de los saldos a favor', () => {
  it('Juan con $50.000 a favor: carga, con su cliente', () => {
    const found = plan([row(1, '50.000')]);
    expect(found.rows.get(1)).toMatchObject({ action: 'create', issues: [], credit: { customer_id: 7, customer_name: 'Juan Pérez' } });
    expect([+found.total, found.cards, found.table_errors]).toEqual([50_000, [], []]);
  });

  it('un saldo negativo se rechaza y dice por dónde entra; los demás cargan', () => {
    const found = plan([row(1, '-30.000'), row(2, 10_000, '52000002')]);
    expect(said(found, 1)).toEqual(['error', ['balance_negative']]);
    expect(found.rows.get(1)!.issues[0].message).toContain('cuenta por cobrar');
    expect([said(found, 2), +found.total]).toEqual([['create', []], 10_000]);
  });

  it('en cero se omite con motivo; vacío o ilegible es error', () => {
    const found = plan([row(1, 0), row(2, ''), row(3, 'mucho')]);
    expect([1, 2, 3].map((id) => said(found, id))).toEqual([['skip', ['zero_balance']], ['error', ['required']], ['error', ['invalid_amount']]]);
  });

  it('un cliente con saldo muestra el antes y el después; dos filas suyas se suman', () => {
    const found = plan([row(1, 50_000), row(2, 5_000)], { wallets: [wallet()] });
    expect([1, 2].map((id) => found.rows.get(id)!.issues[0].message)).toEqual([
      'Saldo antes: $20.000. Después: $70.000.',
      '«Juan Pérez» viene en varias filas: sus saldos se suman. Saldo antes: $70.000. Después: $75.000.',
    ]);
    expect(found.rows.get(1)!.issues[0].severity).toBe('warning');
  });

  it('lo que traen las hojas anteriores entra en el «antes», y cada hoja dice lo que suma', () => {
    const first = plan([row(1, 50_000), row(2, 5_000)]);
    expect([...first.added].map(([key, amount]) => [key, +amount])).toEqual([['#7', 55_000]]);
    const second = plan([row(3, 10_000)], { wallets: [wallet()], ahead: first.added });
    expect(second.rows.get(3)!.issues[0].message).toBe('«Juan Pérez» también viene en otra hoja de esta importación: sus saldos se suman. Saldo antes: $75.000. Después: $85.000.');
  });

  it('cada interruptor contable apagado dice lo que deja de asentarse', () => {
    const none = { automatic: false, payments: false, wallet: false };
    expect(flowOffMessage(none)).toBeNull();
    expect(flowOffMessage({ ...none, automatic: true })).toContain('no tiene contabilidad automática');
    const payments = flowOffMessage({ ...none, payments: true });
    expect(payments).toContain('cuando un cliente pague con el suyo no se hará el asiento');
    expect(payments).not.toContain('Wallet');
    expect(flowOffMessage({ ...none, wallet: true })).toContain('sí se contabilizan, pero las recargas');
    expect(flowOffMessage({ ...none, payments: true, wallet: true })).toMatch(/«Pagos».*«Wallet»/);
  });

  it('una billetera desactivada detiene su fila, no la tabla', () => {
    const found = plan([row(1, 50_000), row(2, 10, '52000002')], { wallets: [wallet({ is_active: false })] });
    expect([said(found, 1), said(found, 2)]).toEqual([['error', ['wallet_inactive']], ['create', []]]);
  });

  describe('el saldo que tiene viene de otra apertura', () => {
    const again = { wallets: [wallet({ opened: { amount: D(20_000), run_number: 12 } })] };

    it('pregunta y nada queda listo hasta responder', () => {
      const found = plan([row(1, 50_000)], again);
      expect(found.pending).toMatchObject({ kind: 'opening_double_count', details: { count: 1, wallets: 1 } });
      expect(found.pending!.message).toContain('$20.000 de la importación #12');
      expect(found.pending!.options.map((o) => o.value)).toEqual(['exclude', 'load_anyway']);
    });

    it('«No cargar» deja la fila por fuera; «Sumarlo» la carga', () => {
      expect(said(plan([row(1, 50_000)], { ...again, decisions: { opening_double_count: 'exclude' } }), 1)).toEqual(['skip', ['excluded_by_decision']]);
      const added = plan([row(1, 50_000)], { ...again, decisions: { opening_double_count: 'load_anyway' } });
      expect([added.pending, added.rows.get(1)!.action]).toEqual([null, 'create']);
    });

    it('un cliente que la persona no vio al responder vuelve a preguntar', () => {
      const found = plan([row(1, 50_000)], { ...again, decisions: { opening_double_count: 'load_anyway' }, answered_repeats: { mark: 'otra', keys: ['x'], count: 1 } });
      expect(found.pending?.kind).toBe('opening_double_count');
    });
  });

  describe('u6-38 · los anticipos de las reservas', () => {
    const in_file = new Map([['#7', D(20_000)]]);

    it('el de una cita que no entró se omite con su motivo; los demás cargan', () => {
      const found = plan([row(1, 50_000), row(2, 10_000, '52000002')], { without_booking: new Set([1]) });
      expect([said(found, 1), said(found, 2), +found.total]).toEqual([['skip', ['booking_not_loaded']], ['create', []], 10_000]);
    });

    it('cada hoja dice lo que trae de cada cliente, también sin poder cargar todavía', () => {
      const closed = { cutoff: { date: '2026-12-31', period_id: null, create: null, error: 'Diciembre 2026 está cerrado', card: null } };
      expect([...plan([row(1, 50_000), row(2, 5_000), row(3, 0, '52000002')], closed).brings].map(([key, amount]) => [key, +amount])).toEqual([['#7', 55_000]]);
    });

    it('si el cliente también viene en la hoja de saldos del archivo pregunta, y la respuesta manda', () => {
      const rows = [row(1, 50_000), row(2, 10_000, '52000002')];
      const asked = plan(rows, { in_file });
      expect(asked.pending).toMatchObject({ kind: 'opening_double_count', details: { count: 1, wallets: 1 } });
      expect(asked.pending!.message).toContain('Juan Pérez, $50.000 de su cita y $20.000 en la hoja');
      const out = plan(rows, { in_file, decisions: { opening_double_count: 'exclude' } });
      expect([said(out, 1), said(out, 2), +out.total]).toEqual([['skip', ['excluded_by_decision']], ['create', []], 10_000]);
      const both = plan(rows, { in_file, decisions: { opening_double_count: 'load_anyway' } });
      expect([both.pending, +both.total]).toEqual([null, 60_000]);
    });

    it('el cliente es el que encontró la cita, aunque la fila no traiga con qué distinguirlo, y el asiento lleva su nombre', () => {
      const parties = [{ id: 7, tax_id: null, names: ['María -'] }, { id: 8, tax_id: null, names: ['María -'] }];
      const rows = [row(1, 50_000, null, { party_name: 'María (3001112233)' })];
      const found = plan(rows, { parties, booked: new Map([[1, parties[1]]]) });
      expect(found.rows.get(1)).toMatchObject({ action: 'create', credit: { customer_id: 8, customer_name: 'María' } });
      // Corrected by the person, or of a sheet they brought: by what the row says, as always.
      const named = [row(1, 50_000, null, { party_name: 'María -' })];
      const own = plan(named, { parties, booked: new Map() });
      expect([said(own, 1), own.rows.get(1)!.issues[0].message]).toEqual([['error', ['party_ambiguous']], 'Hay 2 clientes con ese dato: escribe el documento. Si no tiene, agrégaselo en Clientes.']);
      expect(plan(named, { parties }).rows.get(1)!.issues[0].message).toBe('Hay 2 clientes con ese dato: escribe el documento.');
    });

    it('si el cliente de la cita ya no está en la tienda, su saldo no busca a otro', () => {
      expect(said(plan([row(1, 50_000)], { booked: new Map([[1, null]]) }), 1)[0]).toBe('error');
    });

    it('si además ya tenía una apertura, la pregunta dice las dos cosas', () => {
      const { pending } = plan([row(1, 50_000)], { in_file, wallets: [wallet({ opened: { amount: D(20_000), run_number: 12 } })] });
      expect(pending!.message).toContain('de la importación #12');
      expect(pending!.message).toContain('en la hoja');
    });
  });

  it.each([true, false])('una llave rota bloquea la tabla, también cuando carga sin asiento (con asiento: %s)', (posts) => {
    const found = plan([row(1, 50_000)], { posts, broken_accounts: [{ label: 'Anticipos de clientes', configured_code: '280505' }] });
    expect(found.table_errors[0]).toContain('Anticipos de clientes');
    expect(said(found, 1)).toEqual(['error', ['opening_table']]);
  });

  it.each([
    ['una llave rota', { broken_accounts: [{ label: 'Anticipos de clientes', configured_code: '280505' }] }],
    ['un mes cerrado', { cutoff: { date: '2026-12-31', period_id: null, create: null, error: 'Diciembre 2026 está cerrado', card: null } }],
  ])('%s deja en error todas las filas que iban a cargar, no solo la primera; las demás conservan su motivo', (_what, extra) => {
    const found = plan([row(1, 50_000), row(2, 10_000, '52000002'), row(3, -5_000), row(4, 0)], extra);
    expect([1, 2, 3, 4].map((id) => said(found, id))).toEqual([
      ['error', ['opening_table']], ['error', ['opening_table']], ['error', ['balance_negative']], ['skip', ['zero_balance']],
    ]);
    // What none of them adds is not counted for the next sheet; the card still compares the whole sum.
    expect([found.added.size, +found.total]).toEqual([0, 60_000]);
    // Nothing was going to load: the first one still says it.
    expect(said(plan([row(1, -5_000)], extra), 1)).toEqual(['error', ['balance_negative', 'opening_table']]);
  });

  it('sin asiento no pide periodo ni contabilidad lista', () => {
    const not_ready = [{ code: 'OPEN_PERIOD', message: 'Abre un periodo.' }];
    expect(plan([row(1, 50_000)], { not_ready }).pending?.kind).toBe('fiscal_not_ready');
    expect(plan([row(1, 50_000)], { posts: false, not_ready }).pending).toBeNull();
  });

  it('un cliente que no existe pregunta; dos con el mismo dato, error', () => {
    expect(plan([row(1, 10, '99999999')]).pending?.kind).toBe('relation');
    const twins = [{ id: 1, tax_id: null, names: ['Luz'] }, { id: 2, tax_id: null, names: ['Luz'] }];
    expect(said(plan([row(1, 10, null, { party_name: 'Luz' })], { parties: twins }), 1)).toEqual(['error', ['party_ambiguous']]);
  });

  it('«No cargar las tablas contables»: ninguna fila entra y cada una dice por qué', () => {
    const found = plan([row(1, 50_000)], { accounting_excluded: true });
    expect([said(found, 1), +found.total]).toEqual([['skip', ['excluded_by_decision']], 0]);
  });
});
