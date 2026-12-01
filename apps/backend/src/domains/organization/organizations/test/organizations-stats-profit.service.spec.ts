import { OrganizationsService } from '../organizations.service';
import { StoresDashboardService } from '../../stores/stores-dashboard.service';
import { RequestContextService } from '@common/context/request-context.service';
import { DatePreset } from '../../../store/analytics/dto/analytics-query.dto';

/** Texto plano de una llamada a `$queryRaw` como tagged template. */
function sqlText(call: any[]): string {
  const [strings] = call;
  return (strings as string[]).join('?');
}

/**
 * Resumen en caja de UNA tienda tal como lo devuelve
 * `FinancialAnalyticsService.getProfitLossSummary` (solo los campos que suma
 * `StoresDashboardService`).
 */
const storeSummary = (netProfit: number) => ({
  cash: {
    income: netProfit * 2,
    income_without_tax: netProfit * 1.8,
    refunds: 0,
    refunds_tax: 0,
    refunds_pending: 0,
    net_profit: netProfit,
    net_profit_after_expenses: netProfit,
    balance: netProfit,
    balance_accumulated: netProfit,
    expenses_paid: 0,
    cost_coverage: { units_total: 1, units_without_cost: 0 },
  },
  operating_expenses: 0,
  comparison: { operating_expenses: 0 },
});

// Ganancia en caja por tienda y período (valores con signo y decimales, como
// en producción: una tienda puede perder plata en el mes).
const NET_PROFIT: Record<string, Record<number, number>> = {
  [DatePreset.THIS_MONTH]: { 1: 12_500_000.4, 2: -4_392_246.15 },
  [DatePreset.LAST_MONTH]: { 1: 60_000_000, 2: 21_810_000.75 },
};

/**
 * QUI-1034 — El Panel Principal de la organización y Mis Tiendas → Ganancias
 * muestran la MISMA Ganancia: ambos salen de `StoresDashboardService`
 * (estado de resultados en caja por tienda), nunca de la fórmula vieja
 * `revenue − cogs − transporte` sobre órdenes completadas.
 */
describe('OrganizationsService.getOrganizationStats — Ganancia (QUI-1034)', () => {
  const ctx = { organization_id: 7, user_id: 1, is_super_admin: false } as any;
  let prisma: any;
  let queryRaw: jest.Mock;
  let analytics: { getProfitLossSummary: jest.Mock };
  let storesDashboard: StoresDashboardService;
  let service: OrganizationsService;

  beforeEach(() => {
    queryRaw = jest.fn().mockResolvedValue([]);
    const unscoped = {
      $queryRaw: queryRaw,
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    prisma = {
      withoutScope: () => unscoped,
      organizations: { findUnique: jest.fn().mockResolvedValue({ id: 7 }) },
      stores: {
        count: jest.fn().mockResolvedValue(2),
        findMany: jest.fn().mockImplementation(async ({ where }) =>
          [
            { id: 1, name: 'Centro' },
            { id: 2, name: 'Norte' },
          ].filter((store) => !where?.id || store.id === where.id),
        ),
      },
      users: { count: jest.fn().mockResolvedValue(3) },
      orders: { count: jest.fn().mockResolvedValue(4) },
    };
    analytics = {
      getProfitLossSummary: jest.fn().mockImplementation(async (query) => {
        const storeId = RequestContextService.getContext()?.store_id as number;
        return storeSummary(NET_PROFIT[query.date_preset][storeId]);
      }),
    };
    storesDashboard = new StoresDashboardService(prisma, analytics as any);
    service = new OrganizationsService(
      prisma,
      { user_sessions: { count: jest.fn().mockResolvedValue(0) } } as any,
      {} as any,
      {} as any,
      {} as any,
      { get: jest.fn().mockResolvedValue(null), set: jest.fn() } as any,
      storesDashboard,
    );
  });

  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.runIsolated(ctx, fn);

  it('la tarjeta Ganancia cuadra con Mis Tiendas → Ganancias del mismo mes', async () => {
    const stats = await run(() => service.getOrganizationStats(7, {}));
    // Lo que pinta Mis Tiendas: GET /organization/stores/dashboard/profit-loss
    const misTiendas = await run(() =>
      storesDashboard.getProfitLossSummary({
        date_preset: DatePreset.THIS_MONTH,
      }),
    );

    expect(stats.stats.revenue.value).toBe(misTiendas.cash.net_profit);
    expect(stats.stats.revenue.value).toBeCloseTo(12_500_000.4 - 4_392_246.15, 2);
    expect(stats.stats.revenue.basis).toBe('cash');
  });

  it('la comparación es contra la Ganancia en caja del mes anterior', async () => {
    const stats = await run(() => service.getOrganizationStats(7, {}));
    const lastMonth = await run(() =>
      storesDashboard.getProfitLossSummary({
        date_preset: DatePreset.LAST_MONTH,
      }),
    );

    expect(stats.stats.revenue.sub_value).toBeCloseTo(
      stats.stats.revenue.value - lastMonth.cash.net_profit,
      2,
    );
    expect(stats.stats.revenue.sub_value).toBeLessThan(0);
  });

  it('ya no calcula la Ganancia sobre órdenes ni resta el transporte de la CxP', async () => {
    await run(() => service.getOrganizationStats(7, {}));

    const presets = analytics.getProfitLossSummary.mock.calls.map(
      ([query]) => query.date_preset,
    );
    expect(new Set(presets)).toEqual(
      new Set([DatePreset.THIS_MONTH, DatePreset.LAST_MONTH]),
    );
    const sql = queryRaw.mock.calls.map(sqlText).join('\n');
    expect(sql).not.toContain('accounts_payable');
  });

  it('reporta la tienda que no entró en la Ganancia (mismo criterio que Mis Tiendas)', async () => {
    analytics.getProfitLossSummary.mockImplementation(async (query) => {
      const storeId = RequestContextService.getContext()?.store_id as number;
      if (storeId === 2) throw new Error('boom');
      return storeSummary(NET_PROFIT[query.date_preset][storeId]);
    });

    const stats = await run(() => service.getOrganizationStats(7, {}));

    expect(stats.stats.revenue.value).toBeCloseTo(12_500_000.4, 2);
    expect(stats.failed_stores).toEqual([{ id: 2, name: 'Norte' }]);
  });

  it('el endpoint /dashboard con filtro de tienda usa la Ganancia en caja de esa tienda', async () => {
    const result = await run(() => service.getDashboard({ store_id: 2 }));

    expect(prisma.stores.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { is_active: true, id: 2 } }),
    );
    expect(result.stats.revenue.value).toBeCloseTo(-4_392_246.15, 2);
    expect(result.stats.revenue.sub_value).toBeCloseTo(
      -4_392_246.15 - 21_810_000.75,
      2,
    );
  });

  it('si fallan todas las tiendas, el panel responde con ganancia 0 y todas en failed_stores', async () => {
    analytics.getProfitLossSummary.mockRejectedValue(new Error('db timeout'));

    const stats = await run(() => service.getOrganizationStats(7, {}));

    expect(stats.stats.revenue.value).toBe(0);
    expect(stats.stats.revenue.sub_value).toBe(0);
    expect(stats.stats.revenue.basis).toBe('cash');
    expect(stats.failed_stores).toEqual([
      { id: 1, name: 'Centro' },
      { id: 2, name: 'Norte' },
    ]);
    // El resto del panel sigue cargando (tiendas, órdenes, gráfico).
    expect(stats.stats.total_stores.value).toBe(2);
    expect(stats.stats.monthly_orders.value).toBe(4);
    expect(stats.profit_trend).toEqual([]);
    // Mis Tiendas → Ganancias conserva su comportamiento (lanza si todas fallan).
    await expect(
      run(() =>
        storesDashboard.getProfitLossSummary({
          date_preset: DatePreset.THIS_MONTH,
        }),
      ),
    ).rejects.toThrow('db timeout');
  });

  it('si una tienda falla solo en el mes anterior, aparece en failed_stores sin duplicados', async () => {
    analytics.getProfitLossSummary.mockImplementation(async (query) => {
      const storeId = RequestContextService.getContext()?.store_id as number;
      if (query.date_preset === DatePreset.LAST_MONTH && storeId === 2) {
        throw new Error('last month timeout');
      }
      return storeSummary(NET_PROFIT[query.date_preset][storeId]);
    });

    const stats = await run(() => service.getOrganizationStats(7, {}));

    expect(stats.stats.revenue.value).toBeCloseTo(
      12_500_000.4 - 4_392_246.15,
      2,
    );
    expect(stats.failed_stores).toEqual([{ id: 2, name: 'Norte' }]);
  });
});
