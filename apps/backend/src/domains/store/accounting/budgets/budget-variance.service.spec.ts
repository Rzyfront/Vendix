import { RequestContextService } from '../../../../common/context/request-context.service';
import { BudgetVarianceService } from './budget-variance.service';

/**
 * F1 r1 P2-1 (F1-R6, R7): lo real de un presupuesto de la organización visto
 * desde una tienda suma solo esa tienda; desde la organización, todas.
 */
describe('BudgetVarianceService · actuals by store', () => {
  const queryRaw = jest.fn().mockResolvedValue([]);
  const prisma: any = {
    budgets: { findFirst: jest.fn() },
    withoutScope: () => ({ $queryRaw: queryRaw }),
  };
  const service = new BudgetVarianceService(prisma);
  // Valores interpolados del SQL: [fiscal_period_id, store_id, store_id, organization_id].
  const storeFilterValue = () => queryRaw.mock.calls[0][2];

  const budget = (store_id: number | null) => ({
    id: 1,
    store_id,
    fiscal_period_id: 9,
    budget_lines: [],
  });
  const setContext = (ctx: Record<string, unknown>) =>
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(ctx as any);

  afterEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
  });

  it('organization budget seen from store Norte: actuals of Norte only', async () => {
    setContext({ organization_id: 1, store_id: 10, app_type: 'STORE_ADMIN' });
    prisma.budgets.findFirst.mockResolvedValue(budget(null));
    await service.getVarianceReport(1);
    expect(storeFilterValue()).toBe(10);
  });

  it('organization budget seen from the organization: consolidated (no store filter)', async () => {
    setContext({ organization_id: 1, store_id: 10, app_type: 'ORG_ADMIN' });
    prisma.budgets.findFirst.mockResolvedValue(budget(null));
    await service.getMonthlyTrend(1);
    expect(storeFilterValue()).toBeNull();
  });

  it('store budget: actuals of the budget store, as before', async () => {
    setContext({ organization_id: 1, store_id: 10, app_type: 'STORE_ADMIN' });
    prisma.budgets.findFirst.mockResolvedValue(budget(10));
    await service.getVarianceReport(1);
    expect(storeFilterValue()).toBe(10);
  });
});
