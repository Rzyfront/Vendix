import { PurchasesAnalyticsService } from './purchases-analytics.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';
import { Granularity } from '../dto';

type MockStorePrismaService = {
  store_settings: { findFirst: jest.Mock };
  purchase_orders: { findMany: jest.Mock };
  purchase_order_payments: { findMany: jest.Mock };
  withoutScope: jest.Mock;
} & Partial<StorePrismaService>;

describe('PurchasesAnalyticsService - Payable Aging (QUI-542)', () => {
  let service: PurchasesAnalyticsService;
  let prisma: MockStorePrismaService;

  const mockContext = {
    store_id: 1,
    organization_id: 10,
    is_super_admin: false,
    is_owner: false,
  };

  // Fixed reference date: 2026-09-20 12:00:00Z
  const AS_OF_DATE_STR = '2026-09-20';
  const AS_OF_TIME = new Date('2026-09-20T23:59:59.999Z').getTime();

  // Helper to create dates relative to AS_OF_TIME
  const daysAgo = (days: number): Date => new Date(AS_OF_TIME - days * 86400000);
  const daysAhead = (days: number): Date => new Date(AS_OF_TIME + days * 86400000);

  beforeEach(() => {
    jest.clearAllMocks();

    prisma = {
      store_settings: { findFirst: jest.fn() },
      purchase_orders: { findMany: jest.fn() },
      purchase_order_payments: { findMany: jest.fn() },
      withoutScope: jest.fn(),
    } as MockStorePrismaService;

    prisma.store_settings.findFirst.mockResolvedValue({
      timezone: 'America/Bogota',
      settings: { general: { timezone: 'America/Bogota' } },
    });

    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(mockContext as any);

    service = new PurchasesAnalyticsService(prisma as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('throws STORE_CONTEXT_001 if store context is missing', async () => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(null as any);
    await expect(service.getPayableAging({})).rejects.toThrow();
  });

  it('correctly aggregates orders by supplier and places balances into aging buckets', async () => {
    const sampleOrders = [
      // Supplier 1: Distribuidora Andina (tax_id + verification_digit)
      // Order 1: Due in 5 days (current) -> total 1000, paid 200 -> balance 800
      {
        id: 101,
        order_number: 'PO-001',
        total_amount: '1000.00',
        order_date: daysAgo(20),
        payment_due_date: daysAhead(5),
        created_at: daysAgo(20),
        supplier_id: 1,
        suppliers: {
          id: 1,
          name: 'Distribuidora Andina',
          code: 'ANDINA',
          tax_id: '900123456',
          verification_digit: '1',
        },
        payments: [{ amount: '200.00', payment_date: daysAgo(5) }],
      },
      // Order 2: Due 15 days ago (1-30 days bucket) -> total 500, paid 0 -> balance 500
      {
        id: 102,
        order_number: 'PO-002',
        total_amount: '500.00',
        order_date: daysAgo(40),
        payment_due_date: daysAgo(15),
        created_at: daysAgo(40),
        supplier_id: 1,
        suppliers: {
          id: 1,
          name: 'Distribuidora Andina',
          code: 'ANDINA',
          tax_id: '900123456',
          verification_digit: '1',
        },
        payments: [],
      },
      // Order 3: Due 45 days ago (31-60 days bucket) -> total 700, paid 100 -> balance 600
      {
        id: 103,
        order_number: 'PO-003',
        total_amount: '700.00',
        order_date: daysAgo(70),
        payment_due_date: daysAgo(45),
        created_at: daysAgo(70),
        supplier_id: 1,
        suppliers: {
          id: 1,
          name: 'Distribuidora Andina',
          code: 'ANDINA',
          tax_id: '900123456',
          verification_digit: '1',
        },
        payments: [{ amount: '100.00', payment_date: daysAgo(10) }],
      },

      // Supplier 2: Importadora Caribe (tax_id only, no verification digit)
      // Order 4: Due 75 days ago (61-90 days bucket) -> total 1200, paid 0 -> balance 1200
      {
        id: 201,
        order_number: 'PO-004',
        total_amount: '1200.00',
        order_date: daysAgo(100),
        payment_due_date: daysAgo(75),
        created_at: daysAgo(100),
        supplier_id: 2,
        suppliers: {
          id: 2,
          name: 'Importadora Caribe',
          code: 'CARIBE',
          tax_id: '800555666',
          verification_digit: null,
        },
        payments: [],
      },
      // Order 5: Due 120 days ago (>90 days bucket) -> total 2000, paid 500 -> balance 1500
      {
        id: 202,
        order_number: 'PO-005',
        total_amount: '2000.00',
        order_date: daysAgo(150),
        payment_due_date: daysAgo(120),
        created_at: daysAgo(150),
        supplier_id: 2,
        suppliers: {
          id: 2,
          name: 'Importadora Caribe',
          code: 'CARIBE',
          tax_id: '800555666',
          verification_digit: null,
        },
        payments: [{ amount: '500.00', payment_date: daysAgo(60) }],
      },

      // Supplier 3: Proveedor Local (no tax_id, fallback to code)
      // Order 6: Fully paid (balance 0) -> should be excluded!
      {
        id: 301,
        order_number: 'PO-006',
        total_amount: '300.00',
        order_date: daysAgo(10),
        payment_due_date: daysAgo(5),
        created_at: daysAgo(10),
        supplier_id: 3,
        suppliers: {
          id: 3,
          name: 'Proveedor Local',
          code: 'LOCAL-01',
          tax_id: null,
          verification_digit: null,
        },
        payments: [{ amount: '300.00', payment_date: daysAgo(1) }],
      },
    ];

    prisma.purchase_orders.findMany.mockResolvedValue(sampleOrders as any);

    // Mock last payments query
    prisma.purchase_order_payments.findMany.mockResolvedValue([
      { payment_date: daysAgo(5), purchase_order: { supplier_id: 1 } },
      { payment_date: daysAgo(10), purchase_order: { supplier_id: 1 } },
      { payment_date: daysAgo(60), purchase_order: { supplier_id: 2 } },
    ] as any);

    const result = await service.getPayableAging({ as_of: AS_OF_DATE_STR, page: 1, limit: 10 });

    expect(result).toBeDefined();
    expect(result.data).toHaveLength(2); // Supplier 3 has 0 balance, excluded

    // Order of rows: sorted by total_outstanding descending
    // Supplier 2 total: 1200 + 1500 = 2700
    // Supplier 1 total: 800 + 500 + 600 = 1900
    const sup2 = result.data[0];
    expect(sup2.supplier_id).toBe(2);
    expect(sup2.supplier_name).toBe('Importadora Caribe');
    expect(sup2.supplier_document).toBe('800555666'); // Tax id without DV
    expect(sup2.total_paid).toBe(500);
    expect(sup2.current).toBe(0);
    expect(sup2.days_1_30).toBe(0);
    expect(sup2.days_31_60).toBe(0);
    expect(sup2.days_61_90).toBe(1200);
    expect(sup2.days_over_90).toBe(1500);
    expect(sup2.total_outstanding).toBe(2700);
    expect(sup2.due_date).toEqual(daysAgo(120));
    expect(sup2.due_in_days).toBe(-120);
    expect(sup2.last_payment_date).toEqual(daysAgo(60));

    const sup1 = result.data[1];
    expect(sup1.supplier_id).toBe(1);
    expect(sup1.supplier_name).toBe('Distribuidora Andina');
    expect(sup1.supplier_document).toBe('900123456-1'); // Formatted tax_id + DV
    expect(sup1.total_paid).toBe(300);
    expect(sup1.current).toBe(800);
    expect(sup1.days_1_30).toBe(500);
    expect(sup1.days_31_60).toBe(600);
    expect(sup1.days_61_90).toBe(0);
    expect(sup1.days_over_90).toBe(0);
    expect(sup1.total_outstanding).toBe(1900);
    expect(sup1.due_date).toEqual(daysAgo(45));
    expect(sup1.due_in_days).toBe(-45);
    expect(sup1.last_payment_date).toEqual(daysAgo(5));

    // Global totals
    expect(result.meta.totals.total_paid).toBe(800);
    expect(result.meta.totals.current).toBe(800);
    expect(result.meta.totals.days_1_30).toBe(500);
    expect(result.meta.totals.days_31_60).toBe(600);
    expect(result.meta.totals.days_61_90).toBe(1200);
    expect(result.meta.totals.days_over_90).toBe(1500);
    expect(result.meta.totals.total_outstanding).toBe(4600);

    // Pagination
    expect(result.meta.pagination.total).toBe(2);
    expect(result.meta.pagination.page).toBe(1);
    expect(result.meta.pagination.limit).toBe(10);
  });

  it('filters results by search string', async () => {
    const sampleOrders = [
      {
        id: 101,
        order_number: 'PO-001',
        total_amount: '1000.00',
        order_date: daysAgo(5),
        payment_due_date: daysAgo(5),
        created_at: daysAgo(5),
        supplier_id: 1,
        suppliers: {
          id: 1,
          name: 'Distribuidora Andina',
          code: 'ANDINA',
          tax_id: '900123456',
          verification_digit: '1',
        },
        payments: [],
      },
      {
        id: 201,
        order_number: 'PO-002',
        total_amount: '2000.00',
        order_date: daysAgo(5),
        payment_due_date: daysAgo(5),
        created_at: daysAgo(5),
        supplier_id: 2,
        suppliers: {
          id: 2,
          name: 'Importadora Caribe',
          code: 'CARIBE',
          tax_id: '800555666',
          verification_digit: null,
        },
        payments: [],
      },
    ];

    prisma.purchase_orders.findMany.mockResolvedValue(sampleOrders as any);
    prisma.purchase_order_payments.findMany.mockResolvedValue([]);

    const result = await service.getPayableAging({
      as_of: AS_OF_DATE_STR,
      search: 'caribe',
    });

    expect(result.data).toHaveLength(1);
    expect(result.data[0].supplier_name).toBe('Importadora Caribe');
    expect(result.meta.totals.total_outstanding).toBe(2000);
  });

  it('returns full unpaginated dataset with getPayableAgingForExport', async () => {
    const sampleOrders = [
      {
        id: 101,
        order_number: 'PO-001',
        total_amount: '1000.00',
        order_date: daysAgo(5),
        payment_due_date: daysAgo(5),
        created_at: daysAgo(5),
        supplier_id: 1,
        suppliers: {
          id: 1,
          name: 'Distribuidora Andina',
          code: 'ANDINA',
          tax_id: '900123456',
          verification_digit: '1',
        },
        payments: [],
      },
    ];

    prisma.purchase_orders.findMany.mockResolvedValue(sampleOrders as any);
    prisma.purchase_order_payments.findMany.mockResolvedValue([]);

    const { rows, totals } = await service.getPayableAgingForExport({
      as_of: AS_OF_DATE_STR,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].supplier_id).toBe(1);
    expect(totals.total_outstanding).toBe(1000);
  });
});

/**
 * QUI-1453 — como dueño, el reporte de compras por edades me dice lo mismo que
 * Cuentas por Pagar sobre una compra a cuotas.
 */
describe('PurchasesAnalyticsService - compras a cuotas por edades (QUI-1453)', () => {
  const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
  const cuota = (d: string, over: Record<string, unknown> = {}) => ({
    scheduled_date: day(d), amount: '300000', paid_amount: '0', status: 'planned', ...over,
  });
  const CUOTAS = [cuota('2026-02-20'), cuota('2026-03-20'), cuota('2026-04-20')];

  const read = async (
    order: Record<string, unknown>,
    payables: Array<{ due_date: Date; status: string }> = [],
    as_of = '2026-01-15',
  ) => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 10 } as any);
    const accounts_payable = {
      findMany: jest.fn().mockResolvedValue(payables.map((p) => ({ source_id: 9, ...p }))),
    };
    const service = new PurchasesAnalyticsService({
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      accounts_payable,
      purchase_order_payments: { findMany: jest.fn().mockResolvedValue([]) },
      purchase_orders: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 9, total_amount: '900000', order_date: day('2026-01-05'), created_at: day('2026-01-05'),
            payment_due_date: null, payment_due_rule: null, payment_schedules: CUOTAS, payments: [],
            supplier_id: 1, suppliers: { id: 1, name: 'Proveedor', code: 'P', tax_id: null },
            ...order,
          },
        ]),
      },
    } as any);
    const { rows } = await service.getPayableAgingForExport({ as_of });
    return { row: rows[0], accounts_payable };
  };

  afterEach(() => jest.restoreAllMocks());

  it('sin regla guardada usa la fecha de la cuenta: al día hasta el 4 de febrero', async () => {
    const { row } = await read({}, [{ due_date: day('2026-02-04'), status: 'open' }]);
    expect(row).toMatchObject({ current: 900000, days_1_30: 0, due_date: day('2026-02-04'), due_in_days: 20 });
  });

  it('con regla usa la fecha de la cuenta', async () => {
    const { row } = await read(
      { payment_due_rule: 'next_installment' },
      [{ due_date: day('2026-02-20'), status: 'overdue' }],
      '2026-02-25',
    );
    expect(row).toMatchObject({ current: 0, days_1_30: 900000, due_in_days: -5 });
  });

  it.each([
    ['next_installment', '2026-02-20'],
    ['last_installment', '2026-04-20'],
  ])('sin recibir y con «%s», vence con esa cuota', async (payment_due_rule, due) => {
    const { row } = await read({ payment_due_rule });
    expect(row).toMatchObject({ current: 900000, days_1_30: 0, due_date: day(due) });
  });

  it('sin recibir, una cuota ya pagada no cuenta y una pasada sí está vencida', async () => {
    const { row } = await read(
      {
        payment_due_rule: 'next_installment',
        payment_schedules: [cuota('2026-02-20', { status: 'paid' }), ...CUOTAS.slice(1)],
      },
      [],
      '2026-03-25',
    );
    expect(row).toMatchObject({ days_1_30: 900000, due_date: day('2026-03-20'), due_in_days: -5 });
  });

  it.each([null, 'days'])('sin recibir y con regla %s, el plazo no ha empezado', async (payment_due_rule) => {
    const { row } = await read({ payment_due_rule }, [], '2026-06-01');
    expect(row).toMatchObject({ current: 900000, due_date: null, due_in_days: null });
  });

  it('con una cuenta castigada y otra que se debe, manda la que se debe', async () => {
    const { row } = await read({}, [
      { due_date: day('2026-02-04'), status: 'open' },
      { due_date: day('2025-11-01'), status: 'written_off' },
    ]);
    expect(row).toMatchObject({ current: 900000, due_date: day('2026-02-04') });
  });

  it('lo que vence hoy está al día; mañana, un día de mora', async () => {
    const open = [{ due_date: day('2026-02-04'), status: 'open' }];
    expect((await read({}, open, '2026-02-04')).row).toMatchObject({ current: 900000, due_in_days: 0 });
    expect((await read({}, open, '2026-02-05')).row).toMatchObject({ days_1_30: 900000, due_in_days: -1 });
  });

  it('una compra de contado se mide como siempre, desde la fecha de la orden', async () => {
    const { row, accounts_payable } = await read({ payment_schedules: [] });
    expect(row).toMatchObject({ days_1_30: 900000, due_date: null });
    expect(accounts_payable.findMany).not.toHaveBeenCalled();
  });
});

type MockTrendsPrismaService = {
  purchase_orders: { findMany: jest.Mock };
  store_settings: { findFirst: jest.Mock };
  $queryRaw: jest.Mock;
  withoutScope: jest.Mock;
} & Partial<StorePrismaService>;

describe('PurchasesAnalyticsService - Trends (QUI-547)', () => {
  let service: PurchasesAnalyticsService;
  let prisma: MockTrendsPrismaService;
  let queryRawMock: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();

    queryRawMock = jest.fn();

    prisma = {
      purchase_orders: { findMany: jest.fn() },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      $queryRaw: queryRawMock,
      withoutScope: jest.fn().mockReturnValue({
        $queryRaw: queryRawMock,
      }),
    } as MockTrendsPrismaService;

    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: 10,
      organization_id: 1,
      is_super_admin: false,
      is_owner: false,
    } as any);

    service = new PurchasesAnalyticsService(prisma as any);
  });

  describe('getPurchaseTrends', () => {
    it('throws VendixHttpException when store context is missing', async () => {
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue(null as any);

      await expect(
        service.getPurchaseTrends({
          date_from: '2026-09-01',
          date_to: '2026-09-18',
        } as any),
      ).rejects.toThrow(VendixHttpException);
    });

    it('aggregates purchase trends by period and supplier with correct totals, averages, and summary', async () => {
      const mockDbRows = [
        {
          period: '2026-09-18',
          supplier_id: 101,
          supplier_name: 'Distribuidora Central',
          purchase_count: 3,
          total_amount: 1500000.5,
          items_received: 45,
        },
        {
          period: '2026-09-18',
          supplier_id: 102,
          supplier_name: 'Alimentos del Valle',
          purchase_count: 2,
          total_amount: 800000,
          items_received: 30,
        },
        {
          period: '2026-09-17',
          supplier_id: 101,
          supplier_name: 'Distribuidora Central',
          purchase_count: 1,
          total_amount: 500000,
          items_received: 15,
        },
      ];

      queryRawMock.mockResolvedValue(mockDbRows);

      const result = await service.getPurchaseTrends({
        date_from: '2026-09-01',
        date_to: '2026-09-18',
        granularity: Granularity.DAY,
        page: 1,
        limit: 20,
      } as any);

      expect(result.data).toHaveLength(3);
      expect(result.meta.pagination).toEqual({
        total: 3,
        page: 1,
        limit: 20,
        totalPages: 1,
      });

      // Verify row 1 mapping and avg_purchase
      expect(result.data[0]).toEqual({
        track_id: '2026-09-18_101',
        id: '2026-09-18_101',
        period: '2026-09-18',
        supplier_id: 101,
        supplier_name: 'Distribuidora Central',
        purchase_count: 3,
        total_amount: 1500000.5,
        avg_purchase: 500000.17, // 1500000.5 / 3 = 500000.1666... -> 500000.17
        items_received: 45,
      });

      // Verify overall summary across all rows
      expect(result.summary).toEqual({
        purchase_count: 6,
        total_amount: 2800000.5,
        avg_purchase: 466666.75, // 2800000.5 / 6 = 466666.75
        items_received: 90,
      });
    });

    it('paginates results correctly while keeping period-wide summary intact', async () => {
      const mockDbRows = [
        {
          period: '2026-09-18',
          supplier_id: 101,
          supplier_name: 'A',
          purchase_count: 1,
          total_amount: 100,
          items_received: 10,
        },
        {
          period: '2026-09-17',
          supplier_id: 102,
          supplier_name: 'B',
          purchase_count: 1,
          total_amount: 200,
          items_received: 20,
        },
      ];

      queryRawMock.mockResolvedValue(mockDbRows);

      const page1 = await service.getPurchaseTrends({
        date_from: '2026-09-01',
        date_to: '2026-09-18',
        page: 1,
        limit: 1,
      } as any);

      expect(page1.data).toHaveLength(1);
      expect(page1.data[0].supplier_name).toBe('A');
      expect(page1.meta.pagination.totalPages).toBe(2);
      expect(page1.summary.total_amount).toBe(300); // whole period sum

      const page2 = await service.getPurchaseTrends({
        date_from: '2026-09-01',
        date_to: '2026-09-18',
        page: 2,
        limit: 1,
      } as any);

      expect(page2.data).toHaveLength(1);
      expect(page2.data[0].supplier_name).toBe('B');
      expect(page2.summary.total_amount).toBe(300);
    });

    it('handles empty datasets safely without division by zero', async () => {
      queryRawMock.mockResolvedValue([]);

      const result = await service.getPurchaseTrends({
        date_from: '2026-09-01',
        date_to: '2026-09-18',
      } as any);

      expect(result.data).toEqual([]);
      expect(result.meta.pagination.total).toBe(0);
      expect(result.summary).toEqual({
        purchase_count: 0,
        total_amount: 0,
        avg_purchase: 0,
        items_received: 0,
      });
    });

    it('supports supplier_id and search filters', async () => {
      queryRawMock.mockResolvedValue([]);

      await service.getPurchaseTrends({
        date_from: '2026-09-01',
        date_to: '2026-09-18',
        supplier_id: 42,
        search: 'Lácteos',
      } as any);

      expect(queryRawMock).toHaveBeenCalledTimes(1);
    });
  });

  describe('getPurchaseTrendsForExport', () => {
    it('returns all rows unpaginated for XLSX generation', async () => {
      const mockDbRows = [
        {
          period: '2026-09-18',
          supplier_id: 101,
          supplier_name: 'Distribuidora Central',
          purchase_count: 2,
          total_amount: 1000000,
          items_received: 20,
        },
      ];

      queryRawMock.mockResolvedValue(mockDbRows);

      const rows = await service.getPurchaseTrendsForExport({
        date_from: '2026-09-01',
        date_to: '2026-09-18',
      } as any);

      expect(rows).toHaveLength(1);
      expect(rows[0]).toEqual({
        track_id: '2026-09-18_101',
        id: '2026-09-18_101',
        period: '2026-09-18',
        supplier_id: 101,
        supplier_name: 'Distribuidora Central',
        purchase_count: 2,
        total_amount: 1000000,
        avg_purchase: 500000,
        items_received: 20,
      });
    });

    it('getPurchasesTrendsForExport alias calls getPurchaseTrendsForExport', async () => {
      queryRawMock.mockResolvedValue([]);

      const rows = await service.getPurchasesTrendsForExport({
        date_from: '2026-09-01',
        date_to: '2026-09-18',
      } as any);

      expect(rows).toEqual([]);
    });
  });
});

describe('PurchasesAnalyticsService - Summary detail (QUI-696)', () => {
  let service: PurchasesAnalyticsService;
  let queryRawMock: jest.Mock;

  const orderRow = (overrides = {}) => ({
    order_number: 'PO-20260919-172',
    supplier_name: 'Test',
    created_by_name: 'Ana Ríos',
    order_day: '2026-09-18',
    status: 'received',
    net_amount: 20000,
    iva_amount: 3800,
    total_with_iva: 23800,
    ...overrides,
  });
  const zeroItems = {
    tax_charged: 0,
    tax_deductible: 0,
    tax_capitalized: 0,
    units_ordered: 0,
    units_received: 0,
    units_pending: 0,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    queryRawMock = jest.fn();
    const prisma = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      withoutScope: jest.fn().mockReturnValue({ $queryRaw: queryRawMock }),
    };
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
      store_id: 10,
      organization_id: 6,
      is_super_admin: false,
      is_owner: false,
    } as any);
    service = new PurchasesAnalyticsService(prisma as any);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Las dos ventanas corren en Promise.all: se distingue cada query por su SQL.
  // $queryRaw es template tag: el primer argumento es el array de literales.
  const mockQueries = (detailRows: unknown[], detailTotal: bigint) => {
    queryRawMock.mockImplementation((strings: any) => {
      const text = Array.isArray(strings) ? strings.join(' ') : String((strings as any)?.sql ?? '');
      if (text.includes('AS order_day')) return Promise.resolve(detailRows);
      if (text.includes('AS status')) {
        return Promise.resolve([{ status: 'received', orders: 2n, net_spend: 220000 }]);
      }
      if (text.includes('count(*)')) return Promise.resolve([{ total: detailTotal }]);
      return Promise.resolve([zeroItems]);
    });
  };

  it('incluye el detalle por orden del mismo universo que el agregado', async () => {
    const orders = [orderRow(), orderRow({ order_number: 'PO-20260906-146', net_amount: 200000 })];
    mockQueries(orders, 2n);

    const result = await service.getPurchasesSummary({
      date_from: '2026-09-01',
      date_to: '2026-09-30',
    } as any);

    expect(result.orders).toEqual(orders);
    expect(result.orders_total).toBe(2);
    expect(result.orders_truncated).toBe(false);
    expect(result.total_spent).toBe(220000);
    expect(result.total_orders).toBe(2);
  });

  it('corta a 500 filas y transparenta el truncamiento', async () => {
    mockQueries(
      Array.from({ length: 501 }, (_, i) => orderRow({ order_number: `PO-${i}` })),
      600n,
    );

    const result = await service.getPurchasesSummary({
      date_from: '2026-01-01',
      date_to: '2026-12-31',
    } as any);

    expect(result.orders).toHaveLength(500);
    expect(result.orders_total).toBe(600);
    expect(result.orders_truncated).toBe(true);
  });
});
