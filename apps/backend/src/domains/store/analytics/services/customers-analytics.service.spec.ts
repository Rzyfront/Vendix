import { CustomersAnalyticsService } from './customers-analytics.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { Prisma } from '@prisma/client';

/**
 * Mock shape for StorePrismaService. Only the delegates touched by
 * CustomersAnalyticsService.getAbandonedCartsSummary are declared; everything
 * else is `any` so the service constructor accepts it.
 */
type MockStorePrismaService = {
  store_settings: { findFirst: jest.Mock };
  $queryRaw: jest.Mock;
  withoutScope: jest.Mock;
  accounts_receivable?: {
    count: jest.Mock;
    findMany: jest.Mock;
    aggregate: jest.Mock;
  };
  order_installments?: {
    findMany: jest.Mock;
  };
  agreement_installments?: {
    findMany: jest.Mock;
  };
} & Partial<StorePrismaService>;

describe('CustomersAnalyticsService.getAbandonedCartsSummary (QUI-628)', () => {
  let service: CustomersAnalyticsService;
  let prisma: MockStorePrismaService;

  const QUERY = { date_from: '2026-07-08', date_to: '2026-07-08' };

  beforeEach(() => {
    jest.clearAllMocks();

    prisma = {
      store_settings: { findFirst: jest.fn() },
      $queryRaw: jest.fn(),
      withoutScope: jest.fn(),
    } as MockStorePrismaService;

    prisma.store_settings.findFirst.mockResolvedValue(null);

    // Share the same $queryRaw mock across `prisma.$queryRaw` and the
    // `withoutScope()` client. Tests then set per-call responses via
    // mockResolvedValueOnce on the shared function.
    const queryRawMock = prisma.$queryRaw;
    prisma.withoutScope.mockReturnValue({ $queryRaw: queryRawMock });

    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 10, is_super_admin: false, is_owner: false });

    service = new CustomersAnalyticsService(prisma as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('QUI-628: abandoned + recovered share the same denominator family, neither is hardcoded 0', async () => {
    // 30 abandoned carts (subtotal 1000), 70 recovered carts (subtotal 5000).
    // abandonment_rate = 30 / (30 + 70) = 30%; recovery_rate = 70 / 100 = 70%.
    // The OLD code's `recovery_rate = orders / carts` would have produced a
    // bogus number from a different universe; here both sides come from carts.
    prisma.$queryRaw
      .mockResolvedValueOnce([{ count: 30n, total_value: '1000.00' }]) // abandoned
      .mockResolvedValueOnce([{ count: 70n, total_value: '5000.00' }]) // recovered
      .mockResolvedValueOnce([{ count: 25n }]); // previous period abandoned

    const result = await service.getAbandonedCartsSummary(QUERY as any);

    expect(result.total_abandoned_carts).toBe(30);
    expect(result.total_abandoned_value).toBe(1000);
    expect(result.recovered_carts).toBe(70);
    expect(result.recovered_value).toBe(5000);
    expect(result.abandonment_rate).toBe(30);
    expect(result.recovery_rate).toBe(70);
    // growth = (30 - 25) / 25 * 100 = 20, contract returns rounded number
    expect(result.abandonment_rate_growth).toBe(20);
    // previous recovered set was fabricated; null until both periods use the
    // new schema (intentional honesty gap)
    expect(result.recovery_rate_growth).toBeNull();
  });

  it('QUI-628: when previous period had zero abandoned carts, growth is null (not 0%)', async () => {
    prisma.$queryRaw
      .mockResolvedValueOnce([{ count: 5n, total_value: '100.00' }])
      .mockResolvedValueOnce([{ count: 0n, total_value: '0.00' }])
      .mockResolvedValueOnce([{ count: 0n }]); // previous period: 0

    const result = await service.getAbandonedCartsSummary(QUERY as any);

    // contract: computeGrowth returns null when previous base is 0;
    // the UI must render that as "sin base de comparación", not as 0%
    expect(result.abandonment_rate_growth).toBeNull();
  });

  it('QUI-628: empty period (no abandoned, no recovered) returns 0% rates and null growth', async () => {
    prisma.$queryRaw
      .mockResolvedValueOnce([{ count: 0n, total_value: '0.00' }])
      .mockResolvedValueOnce([{ count: 0n, total_value: '0.00' }])
      .mockResolvedValueOnce([{ count: 0n }]);

    const result = await service.getAbandonedCartsSummary(QUERY as any);

    expect(result.total_abandoned_carts).toBe(0);
    expect(result.recovered_carts).toBe(0);
    expect(result.abandonment_rate).toBe(0);
    expect(result.recovery_rate).toBe(0);
    // potential_recovery_value is gone — it was a duplicate of recovered_value
    expect((result as any).potential_recovery_value).toBeUndefined();
  });

  it('QUI-628: abandoned + recovered uses carts.last_activity_at / carts.converted_at (single time column per side)', async () => {
    // The SQL strings sent to $queryRaw are the contract: one date column per
    // side. Prisma.sql template literals produce Sql value objects, so we
    // serialize each call's first argument via JSON.stringify to inspect the
    // embedded SQL fragments.
    prisma.$queryRaw
      .mockResolvedValueOnce([{ count: 0n, total_value: '0.00' }])
      .mockResolvedValueOnce([{ count: 0n, total_value: '0.00' }])
      .mockResolvedValueOnce([{ count: 0n }]);

    await service.getAbandonedCartsSummary(QUERY as any);

    const calls = prisma.$queryRaw.mock.calls.map((c) => {
      const arg = c[0] as any;
      // Prisma's Sql value object has a `strings` array of fragments and
      // `values` for parameters. Join the strings to recover the SQL body.
      if (Array.isArray(arg?.strings)) return arg.strings.join(' ');
      return String(arg);
    });
    // Abandoned query: filters by c.last_activity_at (the only time column
    // for the abandoned side). orders.placed_at must NOT appear here — that
    // was the defect of using two parallel date columns.
    expect(
      calls.some(
        (s) => s.includes('c.last_activity_at') && s.includes('cart_items'),
      ),
    ).toBe(true);
    // Recovered query: filters by c.converted_at (the time the cart converted,
    // not the time the order was placed — orders.placed_at appears in the
    // conversion flow but the metric anchors on the cart's own converted_at).
    expect(calls.some((s) => s.includes('c.converted_at'))).toBe(true);
  });

  it('ADR-01 (F-002): abandoned side uses the derived definition, never the stored state', async () => {
    // Nothing ever writes state='abandoned' (writers only put active /
    // converted, expiry deletes items without touching state), so filtering
    // by the stored state measured a structural ~0. The derived definition
    // is: state='active' + last_activity_at older than X + EXISTS items.
    prisma.$queryRaw
      .mockResolvedValueOnce([{ count: 0n, total_value: '0.00' }])
      .mockResolvedValueOnce([{ count: 0n, total_value: '0.00' }])
      .mockResolvedValueOnce([{ count: 0n }]);

    await service.getAbandonedCartsSummary(QUERY as any);

    const sqls = prisma.$queryRaw.mock.calls.map((c) => {
      const arg = c[0] as any;
      if (Array.isArray(arg?.strings)) return arg.strings.join(' ');
      return String(arg);
    });
    // The unreachable stored-state filter must be gone from every query.
    expect(sqls.some((s) => s.includes("c.state = 'abandoned'"))).toBe(false);
    // Abandoned-side queries carry the full derived definition.
    const abandonedSqls = sqls.filter((s) => s.includes('cart_items'));
    expect(abandonedSqls.length).toBeGreaterThan(0);
    for (const s of abandonedSqls) {
      expect(s).toContain("c.state = 'active'");
      expect(s).toContain('c.last_activity_at');
      expect(s).toContain('make_interval');
    }
    // The inactivity window X travels as a bound parameter from the named
    // constant — single source of truth, no hardcoded duplicate here.
    const windowX = (service as any).ABANDONED_CART_INACTIVITY_MINUTES;
    expect(windowX).toBeGreaterThan(0);
    const allValues = prisma.$queryRaw.mock.calls.flatMap((c) => {
      const first = (c[0] as any) ?? {};
      // The mock is invoked as a template tag (`mock\`...${v}...\``), so
      // bound parameters arrive as the trailing call arguments. A real
      // Prisma Sql object would carry them in `.values` instead.
      if (Array.isArray(first.values)) return first.values as unknown[];
      return c.slice(1) as unknown[];
    });
    expect(allValues).toContain(windowX);
    // Recovered side is untouched: still the stored converted state.
    expect(sqls.some((s) => s.includes("c.state = 'converted'"))).toBe(true);
  });
});

describe('CustomersAnalyticsService.getAccountsReceivable (QUI-540)', () => {
  let service: CustomersAnalyticsService;
  let prisma: MockStorePrismaService;

  beforeEach(() => {
    jest.clearAllMocks();

    prisma = {
      store_settings: { findFirst: jest.fn() },
      $queryRaw: jest.fn(),
      withoutScope: jest.fn(),
      accounts_receivable: {
        count: jest.fn(),
        findMany: jest.fn(),
        aggregate: jest.fn(),
      },
      order_installments: {
        findMany: jest.fn().mockResolvedValue([]),
      },
      agreement_installments: {
        findMany: jest.fn().mockResolvedValue([]),
      },
    } as MockStorePrismaService;

    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 10, organization_id: 2, is_super_admin: false, is_owner: false });

    service = new CustomersAnalyticsService(prisma as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('queries open and partial accounts_receivable with positive balance', async () => {
    const mockReceivables = [
      {
        id: 1,
        customer_id: 101,
        source_type: 'order',
        source_id: 50,
        document_number: 'REC-001',
        original_amount: 1000,
        paid_amount: 200,
        balance: 800,
        currency: 'COP',
        issue_date: new Date('2026-06-01'),
        due_date: new Date('2026-06-15'),
        days_overdue: 25,
        last_payment_date: null,
        status: 'partial',
        customer: {
          first_name: 'Juan',
          last_name: 'Perez',
          email: 'juan@example.com',
          document_number: '12345678',
        },
      },
      {
        id: 2,
        customer_id: 102,
        source_type: 'order',
        source_id: 51,
        document_number: 'REC-002',
        original_amount: 500,
        paid_amount: 0,
        balance: 500,
        currency: 'COP',
        issue_date: new Date('2026-05-01'),
        due_date: new Date('2026-05-10'),
        days_overdue: 75,
        last_payment_date: null,
        status: 'open',
        customer: null,
      },
    ];

    prisma.accounts_receivable!.count.mockResolvedValue(2);
    prisma.accounts_receivable!.findMany.mockResolvedValue(mockReceivables);

    const result = await service.getAccountsReceivable({ page: 1, limit: 10 } as any);

    expect(prisma.accounts_receivable!.count).toHaveBeenCalledWith({
      where: {
        store_id: 10,
        status: { in: ['open', 'partial'] },
        balance: { gt: 0 },
      },
    });

    expect(prisma.accounts_receivable!.findMany).toHaveBeenCalledWith({
      where: {
        store_id: 10,
        status: { in: ['open', 'partial'] },
        balance: { gt: 0 },
      },
      select: expect.any(Object),
      orderBy: { due_date: 'asc' },
      skip: 0,
      take: 10,
    });

    expect(result.total).toBe(2);
    expect(result.page).toBe(1);
    expect(result.limit).toBe(10);
    expect(result.data).toHaveLength(2);

    expect(result.data[0]).toEqual({
      id: 1,
      customer_id: 101,
      customer_name: 'Juan Perez',
      customer_email: 'juan@example.com',
      customer_document: '12345678',
      document_number: 'REC-001',
      source_type: 'order',
      source_id: 50,
      issue_date: mockReceivables[0].issue_date,
      due_date: mockReceivables[0].due_date,
      days_overdue: 25,
      aging_bucket: '0-30',
      original_amount: 1000,
      paid_amount: 200,
      balance: 800,
      currency: 'COP',
      status: 'partial',
      status_label: 'Parcial',
      last_payment_date: null,
      installment_info: null,
      installment_current: null,
      installment_total: null,
    });

    expect(result.data[1].aging_bucket).toBe('61-90');
    expect(result.data[1].customer_name).toBe('');
  });

  it('resolves effective due_date and installment_info from pending order installments', async () => {
    const mockReceivable = {
      id: 10,
      customer_id: 101,
      source_type: 'credit_sale',
      source_id: 200,
      document_number: 'POS-2026-0099',
      original_amount: 100000,
      paid_amount: 66666,
      balance: 33334,
      currency: 'COP',
      issue_date: new Date('2026-09-01'),
      due_date: new Date('2026-10-01'), // Old initial due date
      days_overdue: 0,
      last_payment_date: null,
      status: 'partial',
      customer: { first_name: 'Carlos', last_name: 'Ruiz', email: 'c@r.com', document_number: '999' },
    };

    prisma.accounts_receivable!.count.mockResolvedValue(1);
    prisma.accounts_receivable!.findMany.mockResolvedValue([mockReceivable]);

    // Cuota 1 y 2 pagadas, cuota 3 pendiente para diciembre
    prisma.order_installments!.findMany.mockResolvedValue([
      { order_id: 200, installment_number: 1, due_date: new Date('2026-10-01'), state: 'paid' },
      { order_id: 200, installment_number: 2, due_date: new Date('2026-11-01'), state: 'paid' },
      { order_id: 200, installment_number: 3, due_date: new Date('2026-12-01'), state: 'pending' },
    ]);

    const result = await service.getAccountsReceivable({ page: 1, limit: 10 } as any);

    expect(result.data[0].due_date).toEqual(new Date('2026-12-01'));
    expect(result.data[0].installment_info).toBe('Cuota 3 de 3');
    expect(result.data[0].installment_current).toBe(3);
    expect(result.data[0].installment_total).toBe(3);
  });

  it('throws when store context is missing', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(null as any);

    await expect(service.getAccountsReceivable({} as any)).rejects.toThrow();
  });

  it('calculates executive summary across the full portfolio with aging distribution', async () => {
    prisma.accounts_receivable!.aggregate.mockResolvedValue({
      _sum: {
        original_amount: 150000,
        paid_amount: 50000,
        balance: 100000,
      },
      _count: 2,
    });

    const now = new Date();
    const mockAllReceivables = [
      {
        id: 1,
        source_type: 'order',
        source_id: 10,
        balance: 60000,
        due_date: new Date(now.getTime() - 10 * 86400000), // 10 days overdue -> '0-30'
        days_overdue: 10,
      },
      {
        id: 2,
        source_type: 'order',
        source_id: 11,
        balance: 40000,
        due_date: new Date(now.getTime() - 45 * 86400000), // 45 days overdue -> '31-60'
        days_overdue: 45,
      },
    ];
    prisma.accounts_receivable!.findMany.mockResolvedValue(mockAllReceivables);

    const summary = await service.getAccountsReceivableSummary();

    expect(summary.total_balance).toBe(100000);
    expect(summary.total_original).toBe(150000);
    expect(summary.total_paid).toBe(50000);
    expect(summary.total_documents).toBe(2);
    expect(summary.bucket_totals['0-30']).toBe(60000);
    expect(summary.bucket_totals['31-60']).toBe(40000);
    expect(summary.bucket_counts['0-30']).toBe(1);
    expect(summary.bucket_counts['31-60']).toBe(1);
  });
});


/**
 * QUI-627 — Adquisición de clientes. `$queryRaw` es un doble: cada prueba
 * reconstruye el SQL con `Prisma.sql(strings, ...values)` (los fragmentos
 * anidados quedan aplanados en `.sql` y los parámetros en `.values`) y
 * responde según el texto de la consulta.
 */
const sqlOf = (args: unknown[]): { sql: string; values: unknown[] } => {
  const [first, ...values] = args;
  if (!Array.isArray(first)) {
    const q = first as { sql: string; values: unknown[] };
    return { sql: q.sql, values: q.values };
  }
  const q = Prisma.sql(
    first as unknown as TemplateStringsArray,
    ...(values as never[]),
  );
  return { sql: q.sql, values: q.values };
};

const buildService = () => {
  const prisma = {
    store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    $queryRaw: jest.fn(),
    withoutScope: jest.fn(),
  } as MockStorePrismaService;
  prisma.withoutScope.mockReturnValue({ $queryRaw: prisma.$queryRaw });
  jest
    .spyOn(RequestContextService, 'getContext')
    .mockReturnValue({ store_id: 10, is_super_admin: false, is_owner: false });
  return { prisma, service: new CustomersAnalyticsService(prisma as any) };
};

/** Cada consulta a `orders`/`store_users` lleva `<alias>.store_id = ?`. */
const expectStoreIdOnEveryTable = (sql: string) => {
  const refs = [...sql.matchAll(/(?:FROM|JOIN)\s+(orders|store_users)\s+(\w+)/g)];
  expect(refs.length).toBeGreaterThan(0);
  for (const [, , alias] of refs) {
    expect(sql).toContain(`${alias}.store_id = ?`);
  }
};

describe('CustomersAnalyticsService.getCustomersTrends (QUI-627)', () => {
  let service: CustomersAnalyticsService;
  let prisma: MockStorePrismaService;

  const answer = (
    bucketRows: Array<{ period: string; new_customers: bigint }>,
    baseCount: number,
  ) => {
    prisma.$queryRaw.mockImplementation((...args: unknown[]) => {
      const { sql } = sqlOf(args);
      if (sql.includes('AS period')) return Promise.resolve(bucketRows);
      return Promise.resolve([{ count: BigInt(baseCount) }]);
    });
  };

  const windowOf = () => {
    const bucket = prisma.$queryRaw.mock.calls
      .map((c) => sqlOf(c))
      .find((q) => q.sql.includes('AS period'))!;
    const dates = bucket.values.filter((v): v is Date => v instanceof Date);
    return {
      start: new Date(Math.min(...dates.map((d) => d.getTime()))),
      end: new Date(Math.max(...dates.map((d) => d.getTime()))),
    };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    ({ prisma, service } = buildService());
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('nuevos por vinculación a la tienda (store_users."createdAt" con store_id explícito), nunca por el alta global del usuario', async () => {
    answer([], 0);

    await service.getCustomersTrends({
      date_from: '2026-07-01',
      date_to: '2026-07-03',
    } as any);

    const queries = prisma.$queryRaw.mock.calls.map((c) => sqlOf(c));
    expect(queries).toHaveLength(2);
    for (const q of queries) {
      expect(q.sql).toContain('su."createdAt"');
      expect(q.sql).not.toContain('u.created_at');
      expect(q.values).toContain(10);
      expectStoreIdOnEveryTable(q.sql);
    }
    // El bucket es el calendario LOCAL de la tienda sobre la vinculación.
    const bucket = queries.find((q) => q.sql.includes('AS period'))!;
    expect(bucket.sql).toMatch(/lc\.linked_at AT TIME ZONE 'UTC' AT TIME ZONE 'America\/Bogota'/);
    // La base del acumulado son los vinculados ANTES de la ventana.
    const base = queries.find((q) => !q.sql.includes('AS period'))!;
    expect(base.sql).toContain('lc.linked_at < ?');
  });

  it('el acumulado es no decreciente y se mantiene plano en los huecos (protege PR #543)', async () => {
    answer(
      [
        { period: '2026-07-01', new_customers: 2n },
        { period: '2026-07-04', new_customers: 3n },
      ],
      5,
    );

    const series = (await service.getCustomersTrends({
      date_from: '2026-07-01',
      date_to: '2026-07-05',
      granularity: 'day',
    } as any)) as Array<{
      period: string;
      new_customers: number;
      cumulative_customers: number;
    }>;

    expect(series.map((b) => b.period)).toEqual([
      '2026-07-01',
      '2026-07-02',
      '2026-07-03',
      '2026-07-04',
      '2026-07-05',
    ]);
    expect(series.map((b) => b.new_customers)).toEqual([2, 0, 0, 3, 0]);
    expect(series.map((b) => b.cumulative_customers)).toEqual([7, 7, 7, 10, 10]);
    for (let i = 1; i < series.length; i++) {
      expect(series[i].cumulative_customers).toBeGreaterThanOrEqual(
        series[i - 1].cumulative_customers,
      );
    }
  });

  describe('fronteras de TZ (America/Bogota, UTC−5)', () => {
    it('23:00 local cuenta HOY, no mañana', async () => {
      // 23:00 Bogotá del 8 = 04:00Z del 9. El SQL lo rotula '2026-07-08'.
      answer([{ period: '2026-07-08', new_customers: 1n }], 0);
      const series = (await service.getCustomersTrends({
        date_from: '2026-07-08',
        date_to: '2026-07-08',
        granularity: 'day',
      } as any)) as Array<{ period: string; new_customers: number }>;

      const { start, end } = windowOf();
      const at2300Local = new Date('2026-07-09T04:00:00.000Z');
      expect(start.toISOString()).toBe('2026-07-08T05:00:00.000Z');
      expect(at2300Local.getTime()).toBeLessThanOrEqual(end.getTime());
      expect(end.getTime()).toBeLessThan(
        new Date('2026-07-09T05:00:00.000Z').getTime(),
      );
      expect(series).toEqual([
        expect.objectContaining({ period: '2026-07-08', new_customers: 1 }),
      ]);
    });

    it('00:30 local cuenta HOY y 23:59 de ayer queda fuera', async () => {
      answer([{ period: '2026-07-08', new_customers: 1n }], 0);
      await service.getCustomersTrends({
        date_from: '2026-07-08',
        date_to: '2026-07-08',
      } as any);

      const { start, end } = windowOf();
      const at0030Local = new Date('2026-07-08T05:30:00.000Z');
      const yesterday2359Local = new Date('2026-07-08T04:59:00.000Z');
      expect(at0030Local.getTime()).toBeGreaterThanOrEqual(start.getTime());
      expect(at0030Local.getTime()).toBeLessThanOrEqual(end.getTime());
      expect(yesterday2359Local.getTime()).toBeLessThan(start.getTime());
    });

    it('día 1 del mes cae en ESTE mes, no en el anterior', async () => {
      answer([{ period: '2026-07', new_customers: 2n }], 0);
      const series = (await service.getCustomersTrends({
        date_from: '2026-07-01',
        date_to: '2026-07-31',
        granularity: 'month',
      } as any)) as Array<{ period: string; new_customers: number }>;

      const { start } = windowOf();
      // 00:30 local del 1 de julio = 05:30Z: dentro de julio.
      expect(
        new Date('2026-07-01T05:30:00.000Z').getTime(),
      ).toBeGreaterThanOrEqual(start.getTime());
      // 23:00 local del 30 de junio = 04:00Z del 1: fuera (es junio).
      expect(new Date('2026-07-01T04:00:00.000Z').getTime()).toBeLessThan(
        start.getTime(),
      );
      expect(series.map((b) => b.period)).toEqual(['2026-07']);
      expect(series[0].new_customers).toBe(2);
    });

    it('preset «Hoy» a media tarde: el total cierra contra la suma de los buckets horarios del día', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      jest.setSystemTime(new Date('2026-07-08T20:00:00.000Z')); // 15:00 Bogotá
      answer(
        [
          { period: '2026-07-08T00:00', new_customers: 1n },
          { period: '2026-07-08T14:00', new_customers: 2n },
        ],
        4,
      );

      const series = (await service.getCustomersTrends({
        date_preset: 'today',
        granularity: 'hour',
      } as any)) as Array<{
        period: string;
        new_customers: number;
        cumulative_customers: number;
      }>;

      const { start } = windowOf();
      expect(start.toISOString()).toBe('2026-07-08T05:00:00.000Z');
      expect(series.every((b) => b.period.startsWith('2026-07-08T'))).toBe(true);
      const total = series.reduce((acc, b) => acc + b.new_customers, 0);
      expect(total).toBe(3);
      expect(series[series.length - 1].cumulative_customers).toBe(4 + total);
    });
  });
});

describe('CustomersAnalyticsService.getCustomersChannels (QUI-627)', () => {
  let service: CustomersAnalyticsService;
  let prisma: MockStorePrismaService;

  const QUERY = { date_from: '2026-07-01', date_to: '2026-07-31' };

  const answer = (
    linkage: {
      total_at_close: bigint;
      new_in_window: bigint;
      new_in_previous: bigint;
      new_without_purchase: bigint;
    },
    acquisitionRows: Array<{
      channel: string;
      customers: bigint;
      orders: bigint;
      revenue: string;
    }>,
  ) => {
    prisma.$queryRaw.mockImplementation((...args: unknown[]) => {
      const { sql } = sqlOf(args);
      if (sql.includes('DISTINCT ON')) return Promise.resolve(acquisitionRows);
      if (sql.includes('total_at_close')) return Promise.resolve([linkage]);
      return Promise.reject(new Error(`consulta inesperada: ${sql}`));
    });
  };

  const LINKAGE = {
    total_at_close: 120n,
    new_in_window: 7n,
    new_in_previous: 4n,
    new_without_purchase: 4n,
  };

  const queries = () => prisma.$queryRaw.mock.calls.map((c) => sqlOf(c));

  beforeEach(() => {
    jest.clearAllMocks();
    ({ prisma, service } = buildService());
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('canal = primera venta consumada: el cliente que llegó por ecommerce y hoy compra en POS cuenta como ecommerce', async () => {
    // Un cliente: primera venta consumada por ecommerce dentro de la ventana y
    // otra por POS después. Sus 2 órdenes viajan con su canal de adquisición.
    answer({ ...LINKAGE, new_without_purchase: 0n }, [
      { channel: 'ecommerce', customers: 1n, orders: 2n, revenue: '150000.00' },
    ]);

    const result = await service.getCustomersChannels(QUERY as any);

    expect(result.channels).toHaveLength(1);
    expect(result.channels[0]).toEqual(
      expect.objectContaining({ channel: 'ecommerce', customers: 1, orders: 2 }),
    );
    expect(result.channels.some((c) => c.channel === 'pos')).toBe(false);

    const acquisition = queries().find((q) => q.sql.includes('DISTINCT ON'))!;
    expect(acquisition.sql).toContain('DISTINCT ON (o.customer_id)');
    expect(acquisition.sql).toContain(
      'ORDER BY o.customer_id, o.created_at ASC, o.id ASC',
    );
    expect(acquisition.sql).toContain("IN ('delivered', 'finished')");
    // La primera venta se busca en TODA la historia: sin límite de ventana.
    const firstSale = acquisition.sql.slice(
      acquisition.sql.indexOf('DISTINCT ON'),
      acquisition.sql.indexOf('ORDER BY o.customer_id'),
    );
    expect(firstSale).not.toMatch(/created_at\s*[<>]=?/);
    // ...y la ventana se aplica a esa primera venta.
    expect(acquisition.sql).toContain('fs.created_at >= ?');
    expect(acquisition.sql).toContain('fs.created_at <= ?');
    expect(result.acquisition_basis).toEqual({
      method: 'first_completed_sale',
      approximation: true,
      note: 'Canal de la primera compra (aproximación): no hay campo de origen del cliente',
    });
  });

  it('cada % sobre una sola base; `percentage` es el % de clientes adquiridos', async () => {
    answer(LINKAGE, [
      { channel: 'ecommerce', customers: 3n, orders: 5n, revenue: '300000.00' },
      { channel: 'pos', customers: 1n, orders: 3n, revenue: '100000.00' },
    ]);

    const { channels } = await service.getCustomersChannels(QUERY as any);
    const byChannel = Object.fromEntries(channels.map((c) => [c.channel, c]));

    // Clientes: 3 + 1 + 4 sin compra = 8.
    expect(byChannel['ecommerce'].customers_percentage).toBe(37.5);
    expect(byChannel['pos'].customers_percentage).toBe(12.5);
    expect(byChannel['no_purchase'].customers_percentage).toBe(50);
    // Órdenes: 5 + 3 = 8. Ingreso: 400.000.
    expect(byChannel['ecommerce'].orders_percentage).toBe(62.5);
    expect(byChannel['pos'].orders_percentage).toBe(37.5);
    expect(byChannel['ecommerce'].revenue_percentage).toBe(75);
    expect(byChannel['pos'].revenue_percentage).toBe(25);
    expect(byChannel['no_purchase'].orders_percentage).toBe(0);
    for (const c of channels) {
      expect(c.percentage).toBe(c.customers_percentage);
    }
    const sum = (k: 'customers_percentage' | 'orders_percentage' | 'revenue_percentage') =>
      channels.reduce((acc, c) => acc + c[k], 0);
    expect(sum('customers_percentage')).toBeCloseTo(100, 6);
    expect(sum('orders_percentage')).toBeCloseTo(100, 6);
    expect(sum('revenue_percentage')).toBeCloseTo(100, 6);
  });

  it('el ingreso es operativo (sin IVA), nunca grand_total', async () => {
    answer(LINKAGE, [
      { channel: 'pos', customers: 1n, orders: 1n, revenue: '84033.61' },
    ]);

    const result = await service.getCustomersChannels(QUERY as any);

    const acquisition = queries().find((q) => q.sql.includes('DISTINCT ON'))!;
    expect(acquisition.sql).toContain(
      '(o.subtotal_amount - o.discount_amount + (o.shipping_cost - COALESCE(o.shipping_tax_amount, 0)))',
    );
    expect(queries().every((q) => !q.sql.includes('grand_total'))).toBe(true);
    expect(result.channels[0].revenue).toBe(84033.61);
    expect(result.summary.total_revenue).toBe(84033.61);
  });

  it('store_id explícito en cada subconsulta de orders y store_users', async () => {
    answer(LINKAGE, []);

    await service.getCustomersChannels(QUERY as any);

    const all = queries();
    expect(all).toHaveLength(2);
    for (const q of all) {
      expect(q.values).toContain(10);
      expectStoreIdOnEveryTable(q.sql);
    }
  });

  it('summary separa saldos y flujos, conserva las claves y cuenta nuevos por vinculación', async () => {
    answer(LINKAGE, [
      { channel: 'ecommerce', customers: 3n, orders: 5n, revenue: '300000.00' },
      { channel: 'pos', customers: 1n, orders: 3n, revenue: '100000.00' },
    ]);

    const { summary } = await service.getCustomersChannels(QUERY as any);

    expect(summary).toEqual({
      total_customers: 120,
      total_new_customers: 7,
      total_orders: 8,
      total_revenue: 400000,
      balances: { total_customers: 120 },
      flows: {
        new_customers: 7,
        previous_new_customers: 4,
        new_customers_growth: 75,
        acquired_customers: 4,
        linked_without_purchase: 4,
        orders: 8,
        revenue: 400000,
      },
      dominant_channel: 'ecommerce',
    });
    const linkage = queries().find((q) => q.sql.includes('total_at_close'))!;
    expect(linkage.sql).toContain('su."createdAt"');
    expect(linkage.sql).not.toContain('u.created_at');
  });

  it('sin base previa el crecimiento es null, nunca 0 %', async () => {
    answer({ ...LINKAGE, new_in_previous: 0n }, []);

    const { summary } = await service.getCustomersChannels(QUERY as any);

    expect(summary.flows.new_customers_growth).toBeNull();
  });

  it('«Sin compra» es una fila propia al final y nunca es el canal dominante', async () => {
    answer({ ...LINKAGE, new_without_purchase: 9n }, [
      { channel: 'pos', customers: 1n, orders: 1n, revenue: '1000.00' },
      { channel: 'ecommerce', customers: 2n, orders: 2n, revenue: '2000.00' },
    ]);

    const result = await service.getCustomersChannels(QUERY as any);

    expect(result.channels.map((c) => c.channel)).toEqual([
      'ecommerce',
      'pos',
      'no_purchase',
    ]);
    expect(result.channels[2]).toEqual(
      expect.objectContaining({ customers: 9, orders: 0, revenue: 0 }),
    );
    expect(result.summary.dominant_channel).toBe('ecommerce');
  });

  it('solo vinculados sin compra: no hay canal dominante', async () => {
    answer(LINKAGE, []);

    const result = await service.getCustomersChannels(QUERY as any);

    expect(result.channels.map((c) => c.channel)).toEqual(['no_purchase']);
    expect(result.summary.dominant_channel).toBeNull();
  });
});

/**
 * QUI-627 · Ronda 2 (decisión 10B): las tarjetas del Resumen de Clientes
 * cuentan «nuevos» con la MISMA base que la gráfica (Tendencias): vinculación
 * del cliente a ESTA tienda (`store_users."createdAt"`), no su alta global.
 */
describe('CustomersAnalyticsService.getCustomersSummary (QUI-627 · ronda 2)', () => {
  let service: CustomersAnalyticsService;
  let prisma: MockStorePrismaService & {
    users: { count: jest.Mock };
    orders: { groupBy: jest.Mock; aggregate: jest.Mock };
  };

  const QUERY = { date_from: '2026-07-01', date_to: '2026-07-31' };

  beforeEach(() => {
    jest.clearAllMocks();
    const built = buildService();
    service = built.service;
    prisma = Object.assign(built.prisma, {
      users: { count: jest.fn().mockResolvedValue(120) },
      orders: {
        groupBy: jest.fn().mockResolvedValue([]),
        aggregate: jest.fn().mockResolvedValue({ _sum: { grand_total: null } }),
      },
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('un cliente antiguo (alta global 2024) recién vinculado a la tienda en el período cuenta como nuevo', async () => {
    // Fixture de la BD: un único cliente, `users.created_at` = 2024-03-10
    // (alta global, en otra tienda) y `store_users."createdAt"` = 2026-07-15
    // en la tienda 10. Por alta global NO es nuevo; por vinculación SÍ.
    const linkedAt = new Date('2026-07-15T15:00:00Z');
    prisma.$queryRaw.mockImplementation((...args: unknown[]) => {
      const { sql, values } = sqlOf(args);
      if (!sql.includes('store_users')) {
        return Promise.reject(new Error(`consulta inesperada: ${sql}`));
      }
      const [start, end, prevStart, prevEnd] = values.filter(
        (v): v is Date => v instanceof Date,
      );
      const inWin = (a: Date, b: Date) =>
        linkedAt >= a && linkedAt <= b ? 1n : 0n;
      return Promise.resolve([
        {
          new_in_window: inWin(start, end),
          new_in_previous: inWin(prevStart, prevEnd),
        },
      ]);
    });

    const result = await service.getCustomersSummary(QUERY as any);

    expect(result.new_customers).toBe(1);
    expect(result.new_customers_growth).toBe(0);
    expect(result.total_customers).toBe(120);

    // Ninguna tarjeta cuenta «nuevos» por alta global.
    for (const [args] of prisma.users.count.mock.calls) {
      expect(JSON.stringify(args)).not.toContain('created_at');
    }

    // Misma base que la gráfica: vinculación filtrada por store_id.
    const linkageQueries = prisma.$queryRaw.mock.calls
      .map((c) => sqlOf(c))
      .filter((q) => q.sql.includes('store_users'));
    expect(linkageQueries).toHaveLength(1);
    expect(linkageQueries[0].sql).toContain('su."createdAt"');
    expectStoreIdOnEveryTable(linkageQueries[0].sql);
    expect(linkageQueries[0].values).toContain(10);
  });

  it('el crecimiento compara vinculaciones de la ventana contra el período anterior', async () => {
    prisma.$queryRaw.mockResolvedValue([
      { new_in_window: 6n, new_in_previous: 4n },
    ]);

    const result = await service.getCustomersSummary(QUERY as any);

    expect(result.new_customers).toBe(6);
    expect(result.new_customers_growth).toBe(50);
  });
});
