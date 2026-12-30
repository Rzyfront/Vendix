import { Prisma } from '@prisma/client';
import type { ImportStagingRow } from '../../contracts/imports-contract';
import { layawayFlowOffMessage, planLayaways, type LayawayPlanInput, type LayawayProduct } from './layaway-opening.plan';

/**
 * u6-10 · reglas de los planes separe vigentes
 * (odd/tasks/importador-universal.md §18.3, §18.6.1, PERLA-O6 a, d y e).
 */

const D = (n: number) => new Prisma.Decimal(n);
const row = (id: number, data: Record<string, unknown>): ImportStagingRow => ({
  id, table_id: '1', row_ref: `1:s1:${id}` as ImportStagingRow['row_ref'], row_number: id, action: 'create', status: 'valid', issues: [],
  data: { plan_number: 'S-1', party_tax_id: '52000001', product_sku: 'TV-1', total: '300.000', paid: '120.000', installment_date: '30/01/2027', ...data },
});
const product = (extra: Partial<LayawayProduct> = {}): LayawayProduct => ({
  key: 'p:1', product_id: 1, variant_id: null, sku: 'TV-1', name: 'Televisor', variant_name: null, price: D(300_000), tracks: true, never_sold: false, by_variant: false, price_units: 1, ...extra,
});
const RADIO = product({ key: 'p:2', product_id: 2, sku: 'RA-1', name: 'Radio', price: D(100_000) });
const plan = (rows: ImportStagingRow[], extra: Partial<LayawayPlanInput> = {}) =>
  planLayaways({
    rows,
    parties: [{ id: 7, tax_id: '52000001', names: ['Juan Pérez'] }, { id: 8, tax_id: '52000002', names: ['Ana Ruiz'] }],
    products: [product(), RADIO],
    stock: new Map([['p:1', [5]], ['p:2', [5]]]),
    twins: [],
    decisions: {},
    cutoff: { date: '2026-12-31', period_id: 1, create: null, error: null, card: null },
    accounting_excluded: false,
    posts: true,
    not_ready: [],
    broken_accounts: [],
    today: '2027-01-10',
    ...extra,
  });
type Plan = ReturnType<typeof plan>;
const said = (p: Plan, id = 1) => [p.rows.get(id)!.action, p.rows.get(id)!.issues.map((i) => i.code)];
const words = (p: Plan, id = 1) => p.rows.get(id)!.issues.map((i) => i.message).join(' ');
const due = (p: Plan) => p.drafts[0].installments.map((i) => [i.date, +i.amount]);

describe('u6-10 · plan de los planes separe', () => {
  it('$300.000 con $120.000 pagados: debe $180.000 en su cuota, con su producto y su cliente', () => {
    const found = plan([row(1, {})]);
    expect(said(found)).toEqual(['create', []]);
    const [draft] = found.drafts;
    expect([draft.customer_id, draft.number, +draft.total, +draft.paid, +draft.pending]).toEqual([7, 'S-1', 300_000, 120_000, 180_000]);
    expect(draft.items.map((i) => [i.product.product_id, i.quantity, +i.unit_price, +i.subtotal])).toEqual([[1, 1, 300_000, 300_000]]);
    expect([due(found), +found.total, found.cards]).toEqual([[['2027-01-30', 180_000]], 120_000, []]);
  });

  describe('abonado + pendiente = total', () => {
    it.each([
      ['falta el saldo', { pending: '180.000' }, 'create', []],
      ['solo trae el saldo', { paid: null, pending: '180.000' }, 'create', []],
      ['no suman el total', { pending: '100.000' }, 'error', ['plan_total']],
      ['abonado más que el total', { paid: '320.000' }, 'error', ['paid_over_total']],
      ['saldo más que el total', { paid: null, pending: '320.000' }, 'error', ['pending_over_total']],
      ['sin abonado ni saldo', { paid: null }, 'error', ['required']],
      ['sin total', { total: null }, 'error', ['required']],
      ['negativo', { paid: '-5' }, 'error', ['amount_negative']],
      ['sin fecha de cuota', { installment_date: null }, 'error', ['required']],
    ])('%s', (_what, data, action, codes) => {
      const found = plan([row(1, data)]);
      expect(said(found)).toEqual([action, codes]);
      if (action === 'create') expect([+found.drafts[0].paid, +found.drafts[0].pending]).toEqual([120_000, 180_000]);
    });

    it('sin nada abonado entra y no aporta anticipo', () => {
      const found = plan([row(1, { paid: 0 })]);
      expect([said(found)[0], +found.total, due(found)]).toEqual(['create', 0, [['2027-01-30', 300_000]]]);
    });

    it('pagado completo y sin entregar: entra sin cuotas y dice que se termina con «Completar»', () => {
      const found = plan([row(1, { paid: '300.000', installment_date: null, status: 'Pagado' })]);
      expect([said(found), found.drafts[0].installments]).toEqual([['create', ['plan_paid']], []]);
      expect(words(found)).toContain('«Completar»');
    });
  });

  describe('cuotas', () => {
    it('una por fila: entra lo que falta de la abonada a medias y no las pagadas', () => {
      const found = plan([
        row(1, { installment_number: 1, installment_date: '30/12/2026', installment_amount: '100.000', installment_paid: '100.000' }),
        row(2, { installment_number: 2, installment_date: '30/01/2027', installment_amount: '100.000', installment_paid: '20.000' }),
        row(3, { installment_number: 3, installment_date: '28/02/2027', installment_amount: '100.000' }),
      ]);
      expect([1, 2, 3].map((id) => said(found, id)[0])).toEqual(['create', 'create', 'create']);
      expect([found.drafts.length, due(found), found.drafts[0].items.length]).toEqual([1, [['2027-01-30', 80_000], ['2027-02-28', 100_000]], 1]);
    });

    it('si vienen enteras, lo abonado cubre las primeras', () => {
      const found = plan([1, 2, 3].map((n) => row(n, { installment_number: n, installment_date: `15/0${n}/2027`, installment_amount: '100.000' })));
      expect(due(found)).toEqual([['2027-02-15', 80_000], ['2027-03-15', 100_000]]);
    });

    it('no alcanzan para lo que debe: error con las dos cifras', () => {
      const found = plan([1, 2].map((n) => row(n, { installment_number: n, installment_date: `15/0${n}/2027`, installment_amount: '50.000' })));
      expect(said(found)).toEqual(['error', ['installments_total']]);
      expect(words(found)).toMatch(/\$100\.000.*\$180\.000/);
      expect(said(found, 2)).toEqual(['error', ['plan_incomplete']]);
    });

    it('una fila con cuota y frecuencia arma las que faltan, y el 31 no salta de mes', () => {
      expect(due(plan([row(1, { installment_date: '31/01/2027', installment_amount: '60.000', frequency: 'Mensual' })]))).toEqual([
        ['2027-01-31', 60_000], ['2027-02-28', 60_000], ['2027-03-31', 60_000],
      ]);
      expect(due(plan([row(1, { installment_amount: '80.000', installment_paid: '10.000', frequency: 'Quincenal' })]))).toEqual([
        ['2027-01-30', 70_000], ['2027-02-14', 80_000], ['2027-03-01', 30_000],
      ]);
      const shared = plan([row(1, { installments_pending: 7 })]);
      expect([due(shared).length, +shared.drafts[0].installments.reduce((sum, i) => sum.plus(i.amount), D(0)), said(shared)[1]]).toEqual([7, 180_000, ['frequency_monthly']]);
    });

    it('las vencidas entran vencidas y sin aviso al cliente', () => {
      const found = plan([row(1, { installment_date: '05/01/2027' })]);
      expect([said(found), words(found)]).toEqual([['create', ['installments_overdue']], expect.stringContaining('sin avisarle al cliente')]);
    });

    it('la que vence hoy no está vencida: solo la de un día anterior', () => {
      expect(['09/01/2027', '10/01/2027', '11/01/2027'].map((installment_date) => said(plan([row(1, { installment_date })]))[1])).toEqual([['installments_overdue'], [], []]);
    });
  });

  describe('solo los vigentes', () => {
    it.each(['Cancelado', 'ANULADO', 'anulada'])('«%s» no abre un plan aunque traiga saldo, y lo dice', (status) => {
      const found = plan([row(1, { status }), row(2, { plan_number: 'S-2', party_tax_id: '52000002' })]);
      expect([said(found), found.drafts.map((d) => d.number)]).toEqual([['skip', ['plan_cancelled']], ['S-2']]);
      expect(words(found)).toContain('aunque traiga saldo');
    });

    it('terminado y sin deuda va al archivo; terminado que debe es error', () => {
      const found = plan([row(1, { status: 'Entregado', paid: '300.000' }), row(2, { plan_number: 'S-2', status: 'Entregado' })]);
      expect([said(found), said(found, 2)]).toEqual([['skip', ['plan_ended']], ['error', ['plan_ended_owing']]]);
    });

    it('«Cancelada» solo en una cuota es de esa fila; si las cuotas no explican lo que debe, no entra', () => {
      const parts = (paid: string) => [
        row(1, { paid, status: 'Cancelada', installment_number: 1, installment_date: '30/12/2026', installment_amount: '100.000' }),
        row(2, { paid, installment_number: 2, installment_date: '30/01/2027', installment_amount: '100.000' }),
        row(3, { paid, installment_number: 3, installment_date: '28/02/2027', installment_amount: '100.000' }),
      ];
      expect(due(plan(parts('100.000')))).toEqual([['2027-01-30', 100_000], ['2027-02-28', 100_000]]);
      expect(said(plan(parts('0')))).toEqual(['error', ['installments_total']]);
      // Finished and paid: still finished.
      expect(said(plan(parts('300.000').map((r, i) => ({ ...r, data: { ...r.data, status: i === 0 ? 'Entregado' : null } }))))[1]).toEqual(['plan_ended']);
    });
  });

  /** u6-39 · what is set aside, neither more nor less. */
  describe('u6-39 · un producto repetido', () => {
    const c1 = { installment_number: 1, installment_date: '30/01/2027', installment_amount: '90.000' };
    const c2 = { installment_number: 2, installment_date: '28/02/2027', installment_amount: '90.000' };
    const none = { installment_number: null, installment_date: null, installment_amount: null };
    const two = { quantity: 2, unit_price: '150.000' };
    const one = { quantity: 1, unit_price: '150.000' };
    const radio = { product_sku: 'RA-1' };
    it.each([
      ['«2 · 150.000» en la cuota 1 y vacío en la 2: 2', [{ ...c1, ...two }, c2], { 'TV-1': 2 }, false],
      ['vacío en la cuota 1 y «2 · 150.000» en la 2: 2', [c1, { ...c2, ...two }], { 'TV-1': 2 }, false],
      ['la cantidad en una y el precio en la otra: 2', [{ ...c1, quantity: 2 }, { ...c2, unit_price: '150.000' }], { 'TV-1': 2 }, false],
      ['igual en las dos cuotas: 2, no 4', [{ ...c1, ...two }, { ...c2, ...two }], { 'TV-1': 2 }, false],
      ['por SKU en una y por nombre en la otra: 1', [c1, { ...c2, product_sku: null, product_name: 'televisor' }], { 'TV-1': 1 }, false],
      ['dos filas, la cuota solo en la primera: 2', [{ ...row(0, {}).data, installment_date: '30/01/2027' }, none], { 'TV-1': 2 }, false],
      ['dos filas de la misma cuota: 2', [{}, {}], { 'TV-1': 2 }, false],
      ['dos filas de la misma cuota, con su valor solo en la primera: 2', [{ ...one, installment_number: 1, installment_amount: '180.000' }, { ...one, installment_number: 1, installment_amount: '180.000' }], { 'TV-1': 2 }, false],
      ['dos en cada cuota: 2, no 4', [{ ...c1, ...one }, { ...c1, ...one }, { ...c2, ...one }, { ...c2, ...one }], { 'TV-1': 2 }, false],
      ['dos productos en cada cuota: uno de cada uno', [c1, { ...c1, ...radio }, c2, { ...c2, ...radio }], { 'TV-1': 1, 'RA-1': 1 }, false],
      ['otra cantidad en la otra cuota: el mismo artículo, y se dice', [{ ...c1, ...two }, { ...c2, ...one }], { 'TV-1': 2 }, true],
      ['sumando cada cuota da el total: el mismo artículo, y se dice', [{ ...c1, ...one }, { ...c2, ...one }], { 'TV-1': 1 }, true],
      ['sin cuota y también en dos cuotas: 2, y se dice', [none, c1, c2], { 'TV-1': 2 }, true],
      ['misma cuota, con cantidad y luego vacía: 3, y se dice', [{ ...c1, ...two }, c1], { 'TV-1': 3 }, true],
      ['sin cuota con cantidad y vacía en la única cuota: 3, y se dice', [{ ...none, ...two }, c1], { 'TV-1': 3 }, true],
      ['misma cuota, con cantidad y precio en las dos: 3, sin duda', [{ ...c1, ...two }, { ...c1, quantity: 1, unit_price: '100.000' }], { 'TV-1': 3 }, false],
    ] as const)('%s', (_what, rows, units, told) => {
      const found = plan(rows.map((data, i) => row(i + 1, data as Record<string, unknown>)));
      expect(rows.map((_, i) => said(found, i + 1)[0])).toEqual(rows.map(() => 'create'));
      const set: Record<string, number> = {};
      for (const { product: p, quantity } of found.drafts[0].items) set[p.sku as string] = (set[p.sku as string] ?? 0) + quantity;
      expect(set).toEqual(units);
      expect(+found.drafts[0].items.reduce((sum, i) => sum.plus(i.subtotal), D(0))).toBe(300_000);
      const warned = rows.flatMap((_, i) => found.rows.get(i + 1)!.issues).filter((i) => i.code === 'items_repeated');
      expect(warned.length).toBe(told ? 1 : 0);
      if (told) expect(warned[0]).toMatchObject({ severity: 'warning', message: expect.stringContaining('del plan se aparta') });
    });
  });

  describe('u6-39 · filas canceladas de un plan que sigue', () => {
    const c1 = { installment_number: 1, installment_date: '30/12/2026', installment_amount: '100.000' };
    const c2 = { installment_number: 2, installment_date: '30/01/2027', installment_amount: '180.000' };
    const items = (p: Plan) => p.drafts.map((d) => d.items.map((i) => i.product.sku));

    it('un producto cancelado que repite la cuota del vigente no se aparta, y se dice', () => {
      const found = plan([row(1, { status: 'Vigente' }), row(2, { product_sku: 'RA-1', status: 'Cancelado' })]);
      expect([items(found), said(found), said(found, 2)]).toEqual([[['TV-1']], ['create', []], ['skip', ['plan_line_cancelled']]]);
      const alone = plan([row(1, { status: 'Vigente' }), row(2, { product_sku: 'RA-1', status: 'Cancelado', installment_date: null })]);
      expect([items(alone), said(alone, 2)]).toEqual([[['TV-1']], ['skip', ['plan_line_cancelled']]]);
    });

    it('una cuota cancelada (pagada) del mismo producto no lo saca', () => {
      const found = plan([row(1, { ...c1, status: 'Cancelada' }), row(2, { ...c2, status: 'Vigente' })]);
      expect([items(found), due(found)]).toEqual([[['TV-1']], [['2027-01-30', 180_000]]]);
    });

    it('un producto que solo viene en una cuota cancelada: pide aclararlo', () => {
      const found = plan([row(1, { ...c1, status: 'Cancelada', product_sku: 'RA-1' }), row(2, { ...c2, status: 'Vigente' })]);
      expect([said(found), said(found, 2), found.drafts]).toEqual([['error', ['plan_status_unclear', 'items_shared']], ['error', ['plan_incomplete']], []]);
    });

    // Before u6-39 the whole plan was left out: a status written in some rows is of those rows (§18.6.1).
    it.each([
      ['con la misma cuota', {}],
      ['sin cuota', { installment_date: null }],
    ])('cancelada junto a otra sin estado %s: error que pide el estado, no se omite', (_what, data: { installment_date?: null }) => {
      const found = plan([row(1, { status: 'Cancelado' }), row(2, { product_sku: 'RA-1', ...data })]);
      expect([said(found), said(found, 2), found.drafts]).toEqual([['error', ['plan_incomplete']], ['error', ['plan_status_unclear']], []]);
      expect(words(found, 2)).toContain('escribe «Vigente»');
      // Said, each one goes its way.
      expect(items(plan([row(1, { status: 'Cancelado' }), row(2, { product_sku: 'RA-1', status: 'Vigente', ...data, ...(data.installment_date === null ? { installment_date: '30/01/2027' } : {}) })]))).toEqual([['RA-1']]);
      expect(said(plan([row(1, { status: 'Cancelado' }), row(2, { product_sku: 'RA-1', status: 'Cancelado', ...data })]), 2)).toEqual(['skip', ['plan_cancelled']]);
    });

    it('uno entregado y el otro cancelado: el plan terminó; entregado junto a uno vigente pide corregirlo', () => {
      const over = plan([row(1, { paid: '300.000', status: 'Entregado' }), row(2, { paid: '300.000', product_sku: 'RA-1', status: 'Cancelado' })]);
      expect([said(over), said(over, 2), over.drafts]).toEqual([['skip', ['plan_ended']], ['skip', ['plan_line_cancelled']], []]);
      const half = plan([row(1, { status: 'Vigente' }), row(2, { product_sku: 'RA-1', status: 'Entregado' })]);
      expect([said(half, 2), half.drafts]).toEqual([['error', ['plan_line_delivered']], []]);
    });
  });

  /** One row per installment: the status is decided by installment, however many the plan has. */
  describe('u6-39 · una fila con estado junto a otra que no lo trae, en un plan de varias cuotas', () => {
    const c1 = { installment_number: 1, installment_date: '30/12/2026', installment_amount: '120.000' };
    const c2 = { installment_number: 2, installment_date: '30/01/2027', installment_amount: '180.000' };
    const radio = { product_sku: 'RA-1' };
    const priced = { quantity: 1, unit_price: '300.000' };
    const of = (rows: readonly Record<string, unknown>[], all: Record<string, unknown> = {}) => plan(rows.map((data, i) => row(i + 1, { ...data, ...all })));
    const units = (p: Plan) => p.drafts.flatMap((d) => d.items.map((i) => [i.product.sku, i.quantity]));

    it.each([
      ['cancelada, con otra cuota sin estado', [{ ...c1, status: 'Cancelado' }, c1, c2], 2],
      ['cancelada, con otra cuota vigente', [{ ...c1, status: 'Cancelado' }, c1, { ...c2, status: 'Vigente' }], 2],
      ['cancelada, con cantidad y precio en todas', [{ ...c1, ...priced, status: 'Cancelado' }, { ...c1, ...priced }, { ...c2, ...priced }], 2],
      ['cancelada, con otro producto', [{ ...c1, status: 'Cancelado' }, { ...c1, ...radio }, c2, { ...c2, ...radio }], 2],
      ['entregada, con otra cuota sin estado', [{ ...c1, status: 'Entregado' }, c1, c2], 2],
      ['entregada, con otro producto', [{ ...c1, ...radio, status: 'Entregado' }, c1, c2], 2],
    ] as const)('%s: pide el estado de la que no lo trae', (_what, rows, at) => {
      const found = of(rows);
      expect([found.drafts, said(found, at)[0], said(found, at)[1]]).toEqual([[], 'error', expect.arrayContaining(['plan_status_unclear'])]);
      expect(words(found, at)).toContain('escribe «Vigente»');
      expect(rows.map((_, i) => said(found, i + 1)[0])).toEqual(rows.map(() => 'error'));
    });

    it('dicho el estado, aparta solo lo que sigue', () => {
      expect(units(of([{ ...c1, status: 'Cancelado' }, { ...c1, status: 'Vigente' }, c2]))).toEqual([['TV-1', 1]]);
    });

    it('cuota 1 cancelada o entregada y cuota 2 sin estado, del mismo producto: entra uno', () => {
      for (const status of ['Cancelada', 'Entregado']) expect(units(of([{ ...c1, status }, c2]))).toEqual([['TV-1', 1]]);
    });

    it.each([
      ['vigente', 'Entregado', { ...c2, status: 'Vigente' }],
      ['sin estado', 'Entregado', c2],
      ['vigente', 'Pagado y entregado', { ...c2, status: 'Vigente' }],
    ])('un producto entregado en su propia cuota, con otro %s («%s»): pide corregirlo, no se aparta callado', (_what, status, other) => {
      const found = of([{ ...c1, ...radio, status }, other]);
      expect([said(found)[0], said(found)[1], found.drafts]).toEqual(['error', expect.arrayContaining(['plan_line_delivered']), []]);
    });

    it.each([
      ['sin cuota', {}, {}],
      ['en la misma cuota', c1, c1],
      ['en cuotas distintas', c1, c2],
    ])('pagado completo, uno entregado y otro sin estado %s: no se omite, pide el estado', (_what, one, other) => {
      const none = { installment_number: null, installment_date: null, installment_amount: null };
      const found = of([{ ...none, ...one, ...radio, status: 'Entregado' }, { ...none, ...other }], { paid: '300.000' });
      expect([said(found), said(found, 2), found.drafts]).toEqual([['error', expect.arrayContaining(['plan_incomplete'])], ['error', ['plan_status_unclear']], []]);
      expect(words(found, 2)).toContain('escribe «Vigente»');
    });

    // Round 2: a row without installment is another unit, so what ended may not be set aside on its own.
    const none = { installment_number: null, installment_date: null, installment_amount: null };
    const half = [{ ...c1, installment_amount: '90.000' }, { ...c2, installment_amount: '90.000' }];
    const whole = { ...c2, installment_number: 1 };
    it.each([
      ['entregada sin cuota y otra con cuota sin estado', [{ ...none, status: 'Entregado' }, whole], 1, 'plan_line_delivered'],
      ['entregada sin cuota y dos cuotas sin estado', [{ ...none, status: 'Entregado' }, ...half], 1, 'plan_line_delivered'],
      ['entregada sin cuota y otra con cuota vigente', [{ ...none, status: 'Entregado' }, { ...whole, status: 'Vigente' }], 1, 'plan_line_delivered'],
      ['entregada con cuota y vigente sin cuota', [{ ...whole, status: 'Entregado' }, { ...none, status: 'Vigente' }], 1, 'plan_line_delivered'],
      ['entregada con cuota y otra sin cuota ni estado', [{ ...whole, status: 'Entregado' }, none], 1, 'plan_ended_owing'],
      ['cancelada con cuota y vigente sin cuota', [{ ...whole, status: 'Cancelado' }, { ...none, status: 'Vigente' }], 1, 'plan_status_unclear'],
      ['cancelada con cuota y otra sin cuota ni estado', [{ ...whole, status: 'Cancelado' }, none], 2, 'plan_status_unclear'],
      ['cancelada sin cuota y otra con cuota sin estado', [{ ...none, status: 'Cancelado' }, whole], 2, 'plan_status_unclear'],
      ['cancelada sin cuota y dos cuotas sin estado', [{ ...none, status: 'Cancelado' }, ...half], 2, 'plan_status_unclear'],
      ['cancelada junto a otro producto vigente, y vuelve sin estado', [{ ...c1, status: 'Vigente' }, { ...c1, ...radio, status: 'Cancelado' }, c2, { ...c2, ...radio }], 4, 'plan_status_unclear'],
    ] as const)('el mismo producto, %s: pide aclararlo, no aparta de más', (_what, rows, at, code) => {
      const found = of(rows);
      expect([found.drafts, said(found, at)[0], said(found, at)[1]]).toEqual([[], 'error', expect.arrayContaining([code])]);
      expect(rows.map((_, i) => said(found, i + 1)[0])).toEqual(rows.map(() => 'error'));
    });

    // Round 3: units, not products. A cancelled one leaves in its installment only those that go on there.
    const [p1, p2] = half;
    const on = { status: 'Vigente' };
    const off = { status: 'Cancelado' };
    const at_150 = { quantity: 1, unit_price: '150.000' };
    it.each([
      ['uno vigente y otro cancelado, y los dos vuelven sin estado', [{ ...p1, ...at_150, ...on }, { ...p1, ...at_150, ...off }, { ...p2, ...at_150 }, { ...p2, ...at_150 }], [3, 4]],
      ['lo mismo, con la cuota sin estado primero', [p2, p2, { ...p1, ...on }, { ...p1, ...off }], [1, 2]],
      ['los dos vuelven, uno con estado', [{ ...p1, ...on }, { ...p1, ...off }, { ...p2, ...on }, p2], [4]],
      ['vuelve en una sola fila con las dos unidades', [{ ...p1, ...at_150, ...on }, { ...p1, ...at_150, ...off }, { ...p2, quantity: 2 }], [3]],
      ['dos vigentes en una cuota y uno cancelado en la otra', [{ ...p1, ...on }, { ...p1, ...on }, { ...p2, ...on }, { ...p2, ...off }], [4]],
      ['cancelado en una cuota y vigente en la otra', [{ ...p1, ...on }, { ...p1, ...radio, ...off }, { ...p2, ...on }, { ...p2, ...radio, ...on }], [2]],
      ['vigente, cancelado y otro sin estado en la misma cuota', [{ ...p1, ...on }, { ...p1, ...off }, p1], [3]],
      ['cancelado en su cuota y otro sin cuota ni estado', [{ ...p1, ...on }, { ...p1, ...off }, none], [3]],
      ['cancelado sin cuota, uno vigente y dos sin estado', [{ ...none, ...off }, { ...p1, ...on }, p2, p2], [3, 4]],
    ] as const)('unidades del mismo producto, %s: pide aclararlo', (_what, rows, at) => {
      const found = of(rows);
      expect(found.drafts).toEqual([]);
      expect(rows.map((_, i) => i + 1).filter((id) => said(found, id)[1].includes('plan_status_unclear'))).toEqual(at);
      expect(rows.map((_, i) => said(found, i + 1)[0])).toEqual(rows.map(() => 'error'));
    });

    it.each([
      ['uno vigente y otro cancelado en las dos cuotas', [{ ...p1, ...on }, { ...p1, ...off }, { ...p2, ...on }, { ...p2, ...off }], 1],
      ['uno vigente y otro cancelado, y uno solo sin estado después', [{ ...p1, ...on }, { ...p1, ...off }, p2], 1],
      ['dos vigentes y uno cancelado, y los dos sin estado después', [{ ...p1, ...on }, { ...p1, ...on }, { ...p1, ...off }, p2, p2], 2],
      ['cancelado sin cuota y uno vigente en las dos cuotas', [{ ...none, ...off }, { ...p1, ...on }, { ...p2, ...on }], 1],
    ] as const)('unidades del mismo producto, %s: aparta solo lo que sigue', (_what, rows, count) => {
      const found = of(rows);
      expect(units(found).reduce((sum, [, quantity]) => sum + (quantity as number), 0)).toBe(count);
    });

    it('entregado en una cuota y el mismo producto en otra: entra uno, con aviso', () => {
      for (const other of [c2, { ...c2, ...on }]) {
        const found = of([{ ...c1, status: 'Entregado' }, other]);
        expect([units(found), said(found)]).toEqual([[['TV-1', 1]], ['create', ['plan_line_delivered']]]);
        expect(found.rows.get(1)!.issues[0].severity).toBe('warning');
      }
    });

    it('el producto solo viene en la cuota cancelada: lo que aconseja el error sirve', () => {
      const bare = { ...c2, ...on, product_sku: null };
      const found = of([{ ...c1, status: 'Cancelada' }, bare]);
      expect([said(found), found.drafts]).toEqual([['error', ['plan_status_unclear']], []]);
      expect(words(found)).toMatch(/escribe «Pagada» o repite el producto/);
      expect(units(of([{ ...c1, status: 'Pagada' }, bare]))).toEqual([['TV-1', 1]]);
      expect(units(of([{ ...c1, status: 'Cancelada' }, { ...bare, product_sku: 'TV-1' }]))).toEqual([['TV-1', 1]]);
    });

    it('lo que sigue vigente manda en la cantidad, no lo que terminó en otra cuota', () => {
      const priced_at = (quantity: number, unit_price: string) => ({ quantity, unit_price });
      expect(units(of([{ ...c1, ...priced_at(2, '150.000'), status: 'Entregado' }, { ...c2, ...priced_at(1, '300.000') }]))).toEqual([['TV-1', 1]]);
    });

    it('cancelada sin precio en la cuota 1 junto a la misma vigente, y la cuota 2 sin estado: entra uno', () => {
      expect(units(of([{ ...c1, status: 'Cancelado' }, { ...c1, status: 'Vigente' }, c2]))).toEqual([['TV-1', 1]]);
    });

    it('pagado completo y entregado, con el estado solo en la primera cuota de cada producto: terminó', () => {
      const found = of([{ ...c1, status: 'Entregado' }, { ...c1, ...radio, status: 'Entregado' }, c2, { ...c2, ...radio }], { paid: '300.000' });
      expect([1, 2, 3, 4].map((id) => said(found, id))).toEqual([1, 2, 3, 4].map(() => ['skip', ['plan_ended']]));
    });

    it('«Pago al día» o «Activo - cuota 3 cancelada» en todas las cuotas: el plan entra con lo que debe', () => {
      const half = { installment_amount: '90.000' };
      for (const status of ['Pago al día', 'Vigente, pago al día', 'Pago atrasado', 'Activo - cuota 3 cancelada']) {
        const found = of([{ ...c1, ...half }, { ...c2, ...half }], { status });
        expect([status, due(found)]).toEqual([status, [['2026-12-30', 90_000], ['2027-01-30', 90_000]]]);
      }
    });
  });

  it('u6-39 · lo abonado de los planes que empezaron después del corte va aparte, aunque la tabla tenga un error', () => {
    const rows = [row(1, { paid: '50.000', start_date: '05/01/2027' }), row(2, { plan_number: 'S-2', party_tax_id: '52000002', start_date: '31/12/2026' })];
    for (const broken_accounts of [[], [{ label: 'Anticipos', configured_code: null }]]) {
      const found = plan(rows, { broken_accounts });
      expect([+found.total, +found.late]).toEqual([170_000, 50_000]);
    }
    expect(+plan(rows, { posts: false }).late).toBe(0);
  });

  describe('u6-39 · el estado, donde venga escrito', () => {
    it.each([
      ['Pagado y entregado', 'skip', ['plan_ended']],
      ['Ya entregado', 'skip', ['plan_ended']],
      ['Plan terminado', 'skip', ['plan_ended']],
      ['Separe anulado', 'skip', ['plan_cancelled']],
      ['Sin entregar', 'create', ['plan_paid']],
      ['No entregado', 'create', ['plan_paid']],
      ['Pendiente por entregar', 'create', ['plan_paid']],
      ['Devuelto', 'create', ['status_unknown', 'plan_paid']],
      ['Reembolsado', 'create', ['status_unknown', 'plan_paid']],
      ['Retirado', 'create', ['status_unknown', 'plan_paid']],
    ])('«%s» pagado completo: %s', (status, action, codes) => {
      const found = plan([row(1, { status, paid: '300.000', installment_date: null })]);
      expect([said(found), found.drafts.length]).toEqual([[action, codes], action === 'create' ? 1 : 0]);
      if (codes.includes('status_unknown')) expect(words(found)).toContain(`«${status}»`);
    });

    it('«Pagado y entregado» que aún debe es error; «Vigente» no dice nada', () => {
      expect(said(plan([row(1, { status: 'Pagado y entregado' })]))).toEqual(['error', ['plan_ended_owing']]);
      expect(said(plan([row(1, { status: 'Vigente' })]))).toEqual(['create', []]);
    });
  });

  it('u6-39 · quitar a mano una fila de un plan de varias: el plan lo dice en su primera fila; las de otros, no', () => {
    const rows = [row(1, { total: '400.000' }), row(3, { plan_number: 'S-2', party_tax_id: '52000002' })];
    const found = plan(rows, { excluded_rows: [row(2, { total: '400.000', product_sku: 'RA-1' }), row(4, { plan_number: null })] });
    expect([said(found), said(found, 3)]).toEqual([['create', ['plan_rows_left_out']], ['create', []]]);
    expect(words(found)).toContain('La fila 2');
    expect(said(plan(rows))).toEqual(['create', []]);
  });

  describe('producto y cliente', () => {
    it('dos productos en dos filas son un plan y suman su total', () => {
      const found = plan([row(1, { total: '400.000', unit_price: '300.000', paid: '120.000' }), row(2, { total: '400.000', product_sku: 'RA-1', unit_price: '100.000', installment_date: null })]);
      expect(found.drafts[0].items.map((i) => [i.product.sku, +i.subtotal])).toEqual([['TV-1', 300_000], ['RA-1', 100_000]]);
      expect([found.drafts[0].row_ids, due(found)]).toEqual([[1, 2], [['2027-01-30', 280_000]]]);
    });

    it.each([
      ['no existe', [], { product_sku: 'X' }, 'product_missing'],
      ['se vende por variantes', [product({ by_variant: true })], {}, 'variant_required'],
      ['es un insumo', [product({ never_sold: true })], {}, 'product_not_for_sale'],
      ['dos con el mismo nombre', [product(), product({ key: 'p:9', sku: 'TV-9' })], { product_sku: null, product_name: 'televisor' }, 'product_ambiguous'],
      ['cantidad con decimales', [product()], { quantity: '1,5' }, 'invalid_quantity'],
    ])('%s: error en su fila', (_what, products, data, code) => {
      expect(said(plan([row(1, data)], { products }))).toEqual(['error', [code]]);
    });

    it('sin el cliente en Vendix pregunta, y no carga mientras tanto', () => {
      const found = plan([row(1, { party_tax_id: '99', party_name: 'Luis' })]);
      expect([found.cards.map((c) => c.kind), found.drafts]).toEqual([['relation'], []]);
    });

    it('las filas de un plan con dos clientes o dos totales no se adivinan', () => {
      expect(said(plan([row(1, {}), row(2, { party_tax_id: '52000002' })]), 2)[1]).toContain('plan_two_customers');
      expect(said(plan([row(1, {}), row(2, { total: '500.000' })]), 2)[1]).toContain('plan_figures_differ');
    });
  });

  describe('inventario', () => {
    const two = [row(1, {}), row(2, { plan_number: 'S-2', party_tax_id: '52000002' })];
    const card = (p: Plan) => p.cards.find((c) => c.kind === 'layaway_stock')!;

    it('solo alcanza para uno: el otro queda en su tarjeta, y al dejarlo fuera el primero carga', () => {
      const stock = new Map([['p:1', [1]]]);
      const asked = plan(two, { stock });
      expect([said(asked), said(asked, 2)]).toEqual([['create', []], ['error', ['layaway_stock']]]);
      expect([asked.pending?.kind, asked.drafts.map((d) => d.number)]).toEqual(['layaway_stock', ['S-1']]);
      expect(card(asked).message).toContain('aparta 1 de «Televisor» y hay 0');
      const left = plan(two, { stock, decisions: { layaway_stock: card(asked).options[1].value } });
      expect([said(left, 2), left.pending, left.drafts.length]).toEqual([['skip', ['excluded_by_decision']], null, 1]);
      // Fewer units later is another question.
      expect(plan(two, { stock: new Map(), decisions: { layaway_stock: card(asked).options[1].value } }).pending?.kind).toBe('layaway_stock');
    });

    it('cada reserva sale de una sola bodega; un producto sin inventario no pregunta', () => {
      expect(card(plan([row(1, { quantity: 4 })], { stock: new Map([['p:1', [3, 3]]]) }))).toBeDefined();
      expect(plan([row(1, { quantity: 4 })], { products: [product({ tracks: false })], stock: new Map() }).cards).toEqual([]);
    });

    it('lo que aparta la hoja anterior ya no está para esta', () => {
      const ahead = plan([two[0]]).drafts;
      expect(card(plan([two[1]], { ahead, stock: new Map([['p:1', [1]]]) }))).toBeDefined();
    });
  });

  it('el mismo plan otra vez pregunta; «No cargar» lo deja fuera y «Cargar igual» lo repite', () => {
    const twins = [{ customer_id: 7, customer_ref: null, number: 's-1', total: D(300_000), paid: D(120_000), products: ['p:1'], label: 'ya está como LAY-00001' }];
    const asked = plan([row(1, {})], { twins });
    expect([asked.pending?.kind, asked.cards[0].message.includes('LAY-00001')]).toEqual(['opening_double_count', true]);
    expect(said(plan([row(1, {})], { twins, decisions: { opening_double_count: 'exclude' } }))).toEqual(['skip', ['excluded_by_decision']]);
    expect(plan([row(1, {})], { twins, decisions: { opening_double_count: 'load_anyway' } })).toMatchObject({ pending: null, drafts: [{ number: 'S-1' }] });
    // Another number of the same customer is another plan.
    expect(plan([row(1, { plan_number: 'S-9' })], { twins }).cards).toEqual([]);
    // Without a number, the same figures of another product are another plan.
    const loose = { plan_number: null };
    expect(plan([row(1, loose)], { twins }).pending?.kind).toBe('opening_double_count');
    expect(plan([row(1, { ...loose, product_sku: 'RA-1' })], { twins }).cards).toEqual([]);
    expect(plan([row(1, loose), row(2, { ...loose, product_sku: 'RA-1' })]).cards).toEqual([]);
  });

  it('una cuenta mal configurada bloquea la tabla también sin asiento o sin nada abonado; el periodo, solo con asiento', () => {
    const broken_accounts = [{ label: 'Anticipos de planes separe', configured_code: '11' }];
    for (const extra of [{}, { posts: false }]) {
      const found = plan([row(1, {})], { broken_accounts, ...extra });
      expect([said(found), found.drafts]).toEqual([['error', ['opening_table']], []]);
    }
    expect(said(plan([row(1, { paid: 0 })], { broken_accounts }))[0]).toBe('error');
    const cutoff = { date: '2026-12-31', period_id: null, create: null, error: 'Diciembre 2026 está cerrado', card: null };
    expect([{}, { posts: false }].map((extra) => said(plan([row(1, {})], { cutoff, ...extra }))[0])).toEqual(['error', 'create']);
    expect(said(plan([row(1, { paid: 0 })], { cutoff }))[0]).toBe('create');
  });

  it('si se eligió no cargar las tablas contables, no carga ninguno', () => {
    expect(said(plan([row(1, {})], { accounting_excluded: true }))).toEqual(['skip', ['excluded_by_decision']]);
  });

  it('con la contabilidad apagada dice qué no quedará en asientos', () => {
    expect(layawayFlowOffMessage({ automatic: false, layaway: false })).toBeNull();
    expect(layawayFlowOffMessage({ automatic: false, layaway: true })).toContain('«Plan separe»');
    expect(layawayFlowOffMessage({ automatic: true, layaway: true })).toContain('no tiene contabilidad automática');
  });
});
