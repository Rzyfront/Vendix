import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { SalesAnalyticsService } from './sales-analytics.service';

/** QUI-1396 — tendencias: solo se suman los artículos de las órdenes del período. */
describe('SalesAnalyticsService.getSalesTrends', () => {
  const queryRaw = jest.fn();
  const service = new SalesAnalyticsService(
    {
      withoutScope: () => ({ $queryRaw: queryRaw }),
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    } as never,
    {} as never,
  );
  const run = (query: object) =>
    RequestContextService.runIsolated(
      { store_id: 4, is_super_admin: false, is_owner: false },
      () => service.getSalesTrends(query as never),
    );
  const sql = () => {
    const [strings, ...values] = queryRaw.mock.calls[0];
    return Prisma.sql(strings, ...values).sql;
  };

  beforeEach(() => queryRaw.mockReset().mockResolvedValue([]));

  it.each([
    ['por día', { granularity: 'day', date_from: '2026-12-01', date_to: '2026-12-02' }],
    ['por hora', { granularity: 'hour' }],
  ])('%s: las unidades salen orden por orden, sin las canceladas', async (_n, query) => {
    await run(query);

    expect(sql()).toMatch(
      /LEFT JOIN LATERAL \([\s\S]*items\.order_id = o\.id[\s\S]*items\.cancelled_at IS NULL\s*\) oi ON TRUE/,
    );
    expect(sql()).not.toMatch(/GROUP BY order_id/);
    expect(sql()).toContain('o.store_id = ');
  });

  it('por hora: la cota amplia no reemplaza al día local exacto', async () => {
    await run({ granularity: 'hour' });

    expect(sql()).toContain("INTERVAL '26 hours'");
    expect(sql()).toMatch(/::date\s*= \(NOW\(\) AT TIME ZONE '[^']+'\)::date/);
  });

  it('conserva ventas, órdenes y unidades de cada día', async () => {
    queryRaw.mockResolvedValue([
      { period: '2026-12-01', revenue: '100.5', order_count: 2n, units_sold: '7' },
    ]);

    const rows = await run({ granularity: 'day', date_from: '2026-12-01', date_to: '2026-12-02' });

    expect(rows).toEqual([
      { period: '2026-12-01', revenue: 100.5, orders: 2, units_sold: 7, average_order_value: 50.25 },
      { period: '2026-12-02', revenue: 0, orders: 0, units_sold: 0, average_order_value: 0 },
    ]);
  });
});
