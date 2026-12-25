import { Test } from '@nestjs/testing';
import { AccountsPayableService } from './accounts-payable.service';
import { ApAgingService } from './services/ap-aging.service';
import { ApSchedulingService } from './services/ap-scheduling.service';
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
    withoutScope: () => ({ purchase_orders: orders }),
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
      return { due_soon, total_scheduled, upcoming: upcoming.map((r) => r.id) };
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
