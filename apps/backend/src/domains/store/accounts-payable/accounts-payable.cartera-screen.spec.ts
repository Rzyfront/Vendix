import { Test } from '@nestjs/testing';
import { AccountsPayableService } from './accounts-payable.service';
import { ApAgingService } from './services/ap-aging.service';
import { ApSchedulingService } from './services/ap-scheduling.service';
import { ApDueNotificationsJob } from './jobs/ap-due-notifications.job';
import { ArAgingService } from '../accounts-receivable/services/ar-aging.service';
import { OrgAccountsReceivableService } from '../../organization/accounts-receivable/org-accounts-receivable.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../common/context/request-context.service';

/**
 * Como dueño de una tienda en Cartera, quiero ver a quién le debo, de qué
 * compra y en qué rango de días está cada saldo, para saber qué pagar primero.
 *
 * Los servicios corren sobre el alcance por tienda REAL de `StorePrismaService`;
 * solo las tablas están en memoria.
 */
const DAY = 24 * 60 * 60 * 1000;
const inDays = (n: number) => new Date(Date.now() + n * DAY + 60_000);

const supplier = (id: number, name: string) => ({ id, name });
const payable = (over: Record<string, unknown>) => ({
  organization_id: 1,
  store_id: 70,
  source_type: 'purchase_order',
  source_id: null,
  document_number: null,
  status: 'open',
  ap_payment_schedules: [],
  ...over,
});

const PAYABLES = [
  payable({ id: 1, supplier_id: 5, supplier: supplier(5, 'PW-Proveedor'), source_id: 188, balance: '100000.50', due_date: inDays(3) }),
  // Bodega central: no es de ninguna tienda y todas la ven.
  payable({ id: 2, supplier_id: 5, supplier: supplier(5, 'PW-Proveedor'), store_id: null, source_id: 189, balance: '20000', due_date: inDays(-45), status: 'overdue' }),
  payable({ id: 3, supplier_id: 6, supplier: supplier(6, 'Otro'), source_type: 'support_document', source_id: 188, document_number: 'DS-9', balance: '5000', due_date: inDays(40) }),
  payable({ id: 4, supplier_id: 7, supplier: supplier(7, 'De la tienda B'), store_id: 71, source_id: 190, balance: '999999', due_date: inDays(2) }),
  // Vence por su cuota, no por su propia fecha.
  payable({ id: 5, supplier_id: 6, supplier: supplier(6, 'Otro'), document_number: 'FV-1', balance: '9000', due_date: inDays(1), ap_payment_schedules: [{ status: 'scheduled' }] }),
];
const ORDERS = [
  { id: 188, organization_id: 1, order_number: 'PO-20261225-188' },
  { id: 189, organization_id: 1, order_number: 'PO-20261225-189' },
  { id: 190, organization_id: 1, order_number: 'PO-20261225-190' },
];
const SCHEDULES = [
  { id: 900, status: 'scheduled', scheduled_date: inDays(2), amount: '4000', paid_amount: '1000', accounts_payable: PAYABLES[0] },
  { id: 901, status: 'scheduled', scheduled_date: inDays(30), amount: '7000', paid_amount: '0', accounts_payable: PAYABLES[4] },
  { id: 902, status: 'scheduled', scheduled_date: inDays(2), amount: '888', paid_amount: '0', accounts_payable: PAYABLES[3] },
];

/** Evalúa el subconjunto de `where` que producen los servicios y el alcance. */
function matches(row: any, where: any = {}): boolean {
  return Object.entries<any>(where).every(([key, value]) => {
    if (key === 'OR') return value.some((w: any) => matches(row, w));
    if (key === 'AND') return [value].flat().every((w: any) => matches(row, w));
    const actual = row[key];
    if (value === null || typeof value !== 'object') return actual === value;
    if ('in' in value) return value.in.includes(actual);
    if ('contains' in value) return String(actual ?? '').toLowerCase().includes(value.contains.toLowerCase());
    if ('some' in value) return actual.some((r: any) => matches(r, value.some));
    if ('none' in value) return !actual.some((r: any) => matches(r, value.none));
    if ('gte' in value || 'lte' in value) {
      return (!value.gte || actual >= value.gte) && (!value.lte || actual <= value.lte);
    }
    return !!actual && matches(actual, value);
  });
}

const sumOf = (rows: any[], field: string) => rows.reduce((s, r) => s + Number(r[field] ?? 0), 0);

async function buildPrisma(tables: Record<string, any[]>) {
  const module = await Test.createTestingModule({ providers: [StorePrismaService] }).compile();
  const store_prisma = module.get(StorePrismaService) as any;
  store_prisma.baseClient = {
    organizations: { findUnique: jest.fn().mockResolvedValue({ fiscal_scope: 'STORE' }) },
  };
  const table = (model: string, rows: any[]) => {
    const scoped = (operation: string, run: (found: any[], args: any) => unknown) => (args: any = {}) =>
      store_prisma.applyStoreScoping(model, operation, args, (a: any) =>
        Promise.resolve(run(rows.filter((r) => matches(r, a.where)), a)),
      );
    return {
      findMany: scoped('findMany', (found) => found),
      count: scoped('count', (found) => found.length),
      findFirst: scoped('findFirst', (found) => found[0] ?? null),
      aggregate: scoped('aggregate', (found, a) => ({
        _count: found.length,
        _sum: Object.fromEntries(Object.keys(a._sum).map((f) => [f, sumOf(found, f)])),
      })),
    };
  };
  const orders = {
    findMany: jest.fn(async ({ where }: any) => ORDERS.filter((o) => matches(o, where))),
  };
  return {
    ...Object.fromEntries(Object.entries(tables).map(([name, rows]) => [name, table(name, rows)])),
    // Sin alcance: todas las tiendas, como lo leen los procesos nocturnos.
    withoutScope: () => ({
      ...Object.fromEntries(
        Object.entries(tables).map(([name, rows]) => [
          name,
          { findMany: async ({ where }: any) => rows.filter((row) => matches(row, where)) },
        ]),
      ),
      purchase_orders: orders,
    }),
  } as any;
}

const asStore = <T>(store_id: number, fn: () => Promise<T>) =>
  RequestContextService.run(
    { organization_id: 1, store_id, user_id: 5, is_super_admin: false, is_owner: false },
    fn,
  );

describe('Cuentas por pagar: lo que lee la pantalla de Cartera', () => {
  let prisma: any;
  let service: AccountsPayableService;

  beforeEach(async () => {
    prisma = await buildPrisma({
      accounts_payable: PAYABLES,
      ap_payment_schedules: SCHEDULES,
      ap_payments: [],
    });
    service = new AccountsPayableService(prisma, { emit: jest.fn() } as any);
  });

  it('la lista dice el número de la orden cuando la cuenta no guarda uno', async () => {
    const { data } = await asStore(70, () => service.findAll({} as any));
    expect(data.map((r: any) => [r.id, r.document_number, r.source_number])).toEqual([
      [1, null, 'PO-20261225-188'],
      [2, null, 'PO-20261225-189'],
      // Mismo `source_id` que una orden, pero es otro tipo de documento.
      [3, 'DS-9', null],
      [5, 'FV-1', null],
    ]);
  });

  it('el detalle también lo dice', async () => {
    const detail = await asStore(70, () => service.findOne(1));
    expect(detail.source_number).toBe('PO-20261225-188');
  });

  it('se puede buscar por el número de la orden, sin ver las compras de otra tienda', async () => {
    const own = await asStore(70, () => service.findAll({ search: 'po-20261225-188' } as any));
    expect(own.data.map((r) => r.id)).toEqual([1]);
    const other = await asStore(70, () => service.findAll({ search: 'PO-20261225-190' } as any));
    expect(other.data).toEqual([]);
  });

  it('«Próximo a vencer» suma cuotas por vencer y cuentas sin cuotas, solo de la tienda', async () => {
    const out = await asStore(70, () => service.getDashboard());
    expect(out.due_soon).toEqual({ amount: 103000.5, count: 2 });
    expect(out.total_pending).toEqual({ amount: 114000.5, count: 3 });
    expect(out.total_overdue).toEqual({ amount: 20000, count: 1 });
  });

  it('los próximos vencimientos llevan el número de la orden', async () => {
    const rows = await asStore(70, () => new ApSchedulingService(prisma).getUpcomingSchedules(7));
    expect(rows.map((r) => [r.id, r.accounts_payable.source_number])).toEqual([
      [900, 'PO-20261225-188'],
    ]);
  });

  it('cada saldo queda en su rango, por proveedor, y suma lo mismo que tarjetas y lista', async () => {
    const report = await asStore(70, () => new ApAgingService(prisma).getAgingReport());
    const dashboard = await asStore(70, () => service.getDashboard());
    const list = await asStore(70, () => service.findAll({} as any));

    expect(report.breakdown).toEqual([
      expect.objectContaining({
        id: 5,
        name: 'PW-Proveedor',
        total: 120000.5,
        record_count: 2,
        buckets: { current: 100000.5, days_1_30: 0, days_31_60: 20000, days_61_90: 0, days_91_120: 0, days_120_plus: 0 },
      }),
      expect.objectContaining({ id: 6, name: 'Otro', total: 14000 }),
    ]);
    expect(report.bucket_counts).toMatchObject({ current: 3, days_31_60: 1 });
    expect(report.total).toBe(134000.5);
    expect(sumOf(report.breakdown, 'total')).toBe(report.total);
    expect(dashboard.total_pending.amount + dashboard.total_overdue.amount).toBe(report.total);
    expect(sumOf(list.data, 'balance')).toBe(report.total);
  });

  it.each([
    ['a las 8 p. m. del día del vencimiento', '2027-03-02T01:00:00.000Z', 'current'],
    ['al día siguiente', '2027-03-02T05:00:01.000Z', 'days_1_30'],
  ])('Edades: %s queda en su rango, en hora de la tienda', async (_name, now, bucket) => {
    jest.useFakeTimers({ now: new Date(now), doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const due = payable({ id: 9, supplier_id: 5, supplier: supplier(5, 'PW-Proveedor'), balance: '1000', due_date: new Date('2027-03-01T00:00:00.000Z') });
      const one = await buildPrisma({ accounts_payable: [due] });
      const report = await asStore(70, () => new ApAgingService(one).getAgingReport());
      expect(report.buckets).toMatchObject({ [bucket]: 1000 });
      expect(report.bucket_counts).toMatchObject({ [bucket]: 1 });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('Cuentas por pagar: qué cuotas cuentan en las tarjetas y en «Próximos vencimientos»', () => {
  const dateOnly = (day: string) => new Date(`${day}T00:00:00.000Z`);
  const account = (id: number, over: Record<string, unknown> = {}) =>
    payable({ id, supplier_id: 5, supplier: supplier(5, 'PW-Proveedor'), document_number: `FV-${id}`, balance: '1000', due_date: dateOnly('2027-03-01'), ap_payment_schedules: [{ status: 'scheduled' }], ...over });
  const installment = (id: number, day: string, accounts_payable: any) => ({
    id, status: 'scheduled', scheduled_date: dateOnly(day), amount: '1000', paid_amount: '0', accounts_payable,
  });

  const read = async (schedules: any[], settings: any[] = []) => {
    const prisma = await buildPrisma({
      accounts_payable: schedules.map((s) => s.accounts_payable),
      ap_payment_schedules: schedules,
      ap_payments: [],
      store_settings: settings,
    });
    return asStore(70, async () => {
      const { due_soon, total_scheduled } = await new AccountsPayableService(prisma, { emit: jest.fn() } as any).getDashboard();
      const upcoming = await new ApSchedulingService(prisma).getUpcomingSchedules(7);
      return {
        due_soon,
        total_scheduled,
        upcoming: upcoming.map((r) => r.id),
        pending: upcoming.map((r) => r.pending_amount),
      };
    });
  };

  afterEach(() => jest.useRealTimers());
  const at = (instant: string) =>
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout'], now: new Date(instant) });

  it('una cuenta castigada o pagada ya no suma sus cuotas; una vencida sí', async () => {
    at('2026-12-25T15:00:00.000Z');
    const out = await read([
      installment(1, '2026-12-28', account(1, { status: 'written_off' })),
      installment(2, '2026-12-28', account(2, { status: 'paid', balance: '0' })),
      installment(3, '2026-12-28', account(3, { status: 'overdue' })),
      installment(4, '2026-12-28', account(4, { status: 'partial' })),
    ]);
    expect(out).toEqual({
      due_soon: { amount: 2000, count: 2 },
      total_scheduled: { amount: 2000, count: 2 },
      upcoming: [3, 4],
      pending: [1000, 1000],
    });
  });

  it.each([
    ['en la mañana', '2026-12-25T13:00:00.000Z'],
    // En UTC ya es 26 de diciembre.
    ['a las 9 p. m.', '2026-12-26T02:00:00.000Z'],
  ])('lo que vence hoy cuenta %s, y lo de ayer no', async (_name, instant) => {
    at(instant);
    const out = await read([
      installment(1, '2026-12-24', account(1)),
      installment(2, '2026-12-25', account(2)),
      installment(3, '2027-01-01', account(3)),
      installment(4, '2027-01-02', account(4)),
    ]);
    expect(out.due_soon).toEqual({ amount: 2000, count: 2 });
    expect(out.upcoming).toEqual([2, 3]);
  });

  it('«hoy» es el día de la tienda, no el de Colombia', async () => {
    at('2026-12-26T02:00:00.000Z');
    const out = await read(
      [installment(1, '2026-12-25', account(1)), installment(2, '2026-12-26', account(2))],
      [{ store_id: 70, settings: {}, stores: { timezone: 'Europe/Madrid' } }],
    );
    expect(out.upcoming).toEqual([2]);
  });
});

/**
 * Como dueño que recibió solo una parte de una compra, quiero que «Próximo a
 * vencer» no diga más de lo que debo, para saber cuánto dinero tener listo.
 */
describe('Cuentas por pagar: las cuotas nunca suman más que el saldo de su cuenta', () => {
  const day = (n: number) => new Date(`2027-01-${String(n).padStart(2, '0')}T00:00:00.000Z`);
  // «Hoy» es 1 de enero: la ventana de 7 días llega hasta el 8.
  beforeEach(() =>
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout'], now: new Date('2027-01-01T15:00:00.000Z') }),
  );
  afterEach(() => jest.useRealTimers());

  const read = async (
    account: { balance: string; paid_amount?: string },
    installments: Array<{ day: number; amount: string; paid_amount?: string; status?: string }>,
    from_order = true,
  ) => {
    const ap = payable({
      id: 1, supplier_id: 5, supplier: supplier(5, 'PW-Proveedor'), due_date: day(31), document_number: 'FV-1',
      paid_amount: '0', ap_payment_schedules: [{ status: 'scheduled' }], ...account,
    });
    const prisma = await buildPrisma({
      accounts_payable: [ap],
      ap_payment_schedules: installments.map((s, i) => ({
        id: i + 1, status: s.status ?? 'scheduled', scheduled_date: day(s.day), amount: s.amount,
        paid_amount: s.paid_amount ?? '0', purchase_order_schedule: from_order ? { id: i + 1 } : null, accounts_payable: ap,
      })),
      ap_payments: [],
    });
    return asStore(70, async () => {
      const { due_soon, total_scheduled } = await new AccountsPayableService(prisma, { emit: jest.fn() } as any).getDashboard();
      const upcoming = await new ApSchedulingService(prisma).getUpcomingSchedules(7);
      expect(sumOf(upcoming, 'pending_amount')).toBe(due_soon.amount);
      return { due_soon: due_soon.amount, scheduled: total_scheduled.amount, upcoming: upcoming.map((r) => [r.id, r.pending_amount]) };
    });
  };

  it('compra de $100.000 recibida por $40.000: vencen $40.000', async () => {
    expect(await read({ balance: '40000' }, [{ day: 2, amount: '100000' }])).toEqual({
      due_soon: 40000, scheduled: 40000, upcoming: [[1, 40000]],
    });
  });

  it('lo que falta por recibir se quita de las últimas cuotas', async () => {
    expect(
      await read({ balance: '60000.50' }, [{ day: 2, amount: '50000' }, { day: 5, amount: '50000' }, { day: 7, amount: '50000' }]),
    ).toEqual({ due_soon: 60000.5, scheduled: 60000.5, upcoming: [[1, 50000], [2, 10000.5]] });
  });

  it('el anticipo de una compra no quita su cuota más próxima', async () => {
    // Anticipo de $50.000 (su cuota quedó pagada en la orden) y $60.000 recibidos.
    expect(
      await read({ balance: '10000', paid_amount: '50000' }, [{ day: 2, amount: '30000' }, { day: 5, amount: '20000' }]),
    ).toEqual({ due_soon: 10000, scheduled: 10000, upcoming: [[1, 10000]] });
  });

  it('un pago que no se anotó en las cuotas cubre la más antigua', async () => {
    expect(
      await read({ balance: '50000', paid_amount: '50000' }, [{ day: 2, amount: '50000' }, { day: 20, amount: '50000' }], false),
    ).toEqual({ due_soon: 0, scheduled: 50000, upcoming: [] });
  });

  it('si las cuotas no pasan del saldo, no cambia nada', async () => {
    expect(
      await read({ balance: '80000', paid_amount: '20000' }, [
        { day: 1, amount: '15000', paid_amount: '15000', status: 'processed' },
        { day: 2, amount: '30000', paid_amount: '5000' },
        { day: 20, amount: '55000' },
      ]),
    ).toEqual({ due_soon: 25000, scheduled: 80000, upcoming: [[2, 25000]] });
  });
});

/**
 * Como dueño que recibió solo una parte de una compra, quiero que el detalle de
 * la cuenta y el aviso de vencimiento digan lo mismo que las tarjetas.
 */
describe('Cuentas por pagar: el detalle y el aviso dicen lo que falta de cada cuota', () => {
  const day = (n: number) => new Date(`2027-01-${String(n).padStart(2, '0')}T00:00:00.000Z`);
  beforeEach(() =>
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout'], now: new Date('2027-01-10T12:00:00.000Z') }),
  );
  afterEach(() => jest.useRealTimers());

  const account = (id: number, over: Record<string, unknown>, installments: Array<Record<string, unknown>>) => {
    const ap: any = payable({
      id, supplier_id: 5, supplier: supplier(5, 'PW-Proveedor'), due_date: day(31), document_number: `FV-${id}`, paid_amount: '0', ...over,
    });
    ap.ap_payment_schedules = installments.map((s, i) => ({
      id: id * 10 + i, status: 'scheduled', paid_amount: '0', purchase_order_schedule: { id: id * 10 + i }, ...s,
    }));
    return ap;
  };
  const build = (accounts: any[]) =>
    buildPrisma({
      accounts_payable: accounts,
      ap_payment_schedules: accounts.flatMap((ap) =>
        ap.ap_payment_schedules.map((s: any) => ({ ...s, accounts_payable: ap })),
      ),
      store_settings: [],
    });

  it('el detalle trae lo que falta de cada cuota y conserva la del plan', async () => {
    const prisma = await build([
      account(1, { balance: '40000', paid_amount: '10000' }, [
        { scheduled_date: day(5), amount: '10000', paid_amount: '10000', status: 'processed' },
        { scheduled_date: day(11), amount: '30000' },
        { scheduled_date: day(20), amount: '70000' },
      ]),
      account(2, { balance: '0', status: 'written_off' }, [{ scheduled_date: day(11), amount: '5000' }]),
    ]);
    const service = new AccountsPayableService(prisma, { emit: jest.fn() } as any);
    const read = async (id: number) =>
      (await asStore(70, () => service.findOne(id))).ap_payment_schedules.map((s: any) => [s.amount, s.pending_amount]);

    expect(await read(1)).toEqual([['10000', 0], ['30000', 30000], ['70000', 10000]]);
    expect(await read(2)).toEqual([['5000', 0]]);
  });

  it('el aviso dice lo que se debe, en cada tienda, y calla lo que ya no se debe', async () => {
    const prisma = await build([
      // Compra de $100.000 recibida por $40.000: vence mañana.
      account(1, { balance: '40000' }, [{ scheduled_date: day(11), amount: '100000' }]),
      account(2, { balance: '8000', store_id: 71, status: 'overdue' }, [
        { scheduled_date: day(5), amount: '9000', paid_amount: '1000' },
      ]),
      account(3, { balance: '7000', status: 'written_off' }, [{ scheduled_date: day(5), amount: '7000' }]),
      account(4, { balance: '0', status: 'paid' }, [{ scheduled_date: day(11), amount: '7000' }]),
      // Lo que falta por recibir se quita de la última cuota, aunque esté lejos.
      account(5, { balance: '60000' }, [
        { scheduled_date: day(11), amount: '50000' },
        { scheduled_date: new Date('2027-06-01T00:00:00.000Z'), amount: '50000' },
      ]),
    ]);
    const emit = jest.fn();
    await new ApDueNotificationsJob(prisma, { emit } as any).sweepDueSchedules();

    expect(emit.mock.calls.map(([event, e]) => [event, e.store_id, e.accounts_payable_id, e.amount])).toEqual([
      ['ap_installment.due_soon', 70, 1, 40000],
      ['ap_installment.overdue', 71, 2, 8000],
      ['ap_installment.due_soon', 70, 5, 50000],
    ]);
  });
});

describe('Cuentas por cobrar: vencimientos por cliente', () => {
  const customer = (id: number) => ({ id, first_name: 'Cliente', last_name: String(id), legal_name: null });
  const receivable = (id: number, store_id: number, customer_id: number, days: number, over = {}) => ({
    id, store_id, customer_id, balance: '1000', due_date: inDays(-days), status: 'open',
    customer: customer(customer_id), ...over,
  });
  const RECEIVABLES = [
    // 12 clientes: más de los 10 que trae `top_customers`.
    ...Array.from({ length: 12 }, (_, i) => receivable(i + 1, 70, i + 1, 5)),
    receivable(20, 70, 1, 200, { balance: '500' }),
    receivable(21, 70, 13, -5, { customer: { id: 13, first_name: ' ', last_name: null, legal_name: null } }),
    receivable(22, 70, 1, 5, { status: 'paid', balance: '0' }),
    receivable(23, 70, 1, 5, { status: 'cancelled', balance: '0' }),
    receivable(30, 71, 1, 40),
  ];

  it('trae a todos los clientes con su saldo por rango y conserva lo que ya enviaba', async () => {
    const prisma = await buildPrisma({ accounts_receivable: RECEIVABLES });
    const report = await asStore(70, () => new ArAgingService(prisma).getAgingReport());

    expect(report.breakdown).toHaveLength(13);
    expect(report.breakdown[0]).toEqual({
      id: 1, name: 'Cliente 1', total: 1500, record_count: 2,
      buckets: { current: 0, days_1_30: 1000, days_31_60: 0, days_61_90: 0, days_91_120: 0, days_120_plus: 500 },
    });
    expect(report.breakdown.find((r) => r.id === 13)!.name).toBeNull();
    expect(sumOf(report.breakdown, 'total')).toBe(report.total);
    expect(report.top_customers).toHaveLength(10);
    expect(report.record_count).toBe(14);
  });

  it('la organización suma al mismo cliente de dos tiendas en una sola fila', async () => {
    const prisma = await buildPrisma({ accounts_receivable: RECEIVABLES });
    const orgScope = {
      resolveEffectiveFiscalScope: jest.fn().mockResolvedValue({ fiscal_scope: 'ORGANIZATION', store_id: null, organization_id: 1 }),
      getStoreIdsForOrg: jest.fn().mockResolvedValue([70, 71]),
      runWithStoreContext: asStore,
    };
    const org = new OrgAccountsReceivableService(
      orgScope as any, {} as any, new ArAgingService(prisma), {} as any, {} as any, {} as any,
    );
    const report = await org.getAging();
    expect(report.breakdown.filter((r) => r.id === 1)).toEqual([
      expect.objectContaining({ total: 2500, buckets: expect.objectContaining({ days_31_60: 1000 }) }),
    ]);
    expect(sumOf(report.breakdown, 'total')).toBe(report.total);
  });
});
