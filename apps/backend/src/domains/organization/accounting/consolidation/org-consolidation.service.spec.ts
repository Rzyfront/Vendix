import { RequestContextService } from '../../../../common/context/request-context.service';
import { ConsolidatedReportsService } from '../../../store/accounting/consolidation/consolidated-reports.service';
import { OrgConsolidationController } from './org-consolidation.controller';
import { OrgConsolidationService } from './org-consolidation.service';

/**
 * F9 · T9.4 (F9-R6, F9-R8): consolidation from the organization panel.
 */

const asOrg = <T>(fn: () => Promise<T>) =>
  RequestContextService.run(
    { user_id: 9, organization_id: 1, app_type: 'ORG_ADMIN', is_owner: true, is_super_admin: false } as any,
    fn,
  );

const STORES = [
  { id: 11, name: 'Tienda Norte' },
  { id: 12, name: 'Tienda Sur' },
];

function buildOrg() {
  const orgPrisma = {
    stores: {
      // Scoped by organization: only its own stores are found.
      findFirst: jest.fn(async ({ where }: any) => STORES.find((s) => s.id === where.id) ?? null),
      findMany: jest.fn(async () => STORES),
    },
  };
  const orgScope = {
    requireOrgId: jest.fn(() => 1),
    runWithStoreContext: jest.fn(async (_id: number, cb: () => Promise<unknown>) => cb()),
  };
  const trial = (store_id?: number) => ({
    accounts:
      store_id === 12
        ? [
            { account_id: 1, account_code: '110505', account_type: 'asset', section: 'asset', total_debit: 50, total_credit: 80, balance: -30 },
          ]
        : [
            { account_id: 1, account_code: '110505', account_type: 'asset', section: 'asset', total_debit: 150, total_credit: 110, balance: 40 },
            { account_id: 2, account_code: '413505', account_type: 'revenue', section: 'revenue', total_debit: 5, total_credit: 155, balance: -150 },
            { account_id: 3, account_code: '510506', account_type: 'expense', section: 'operating_expense', total_debit: 130, total_credit: 0, balance: 130 },
            { account_id: 4, account_code: '310505', account_type: 'equity', section: 'equity', total_debit: 0, total_credit: 20, balance: -20 },
            { account_id: 5, account_code: '830505', account_type: 'asset', section: 'memorandum', total_debit: 500, total_credit: 0, balance: 500 },
            { account_id: 6, account_code: '930505', account_type: 'liability', section: 'memorandum', total_debit: 0, total_credit: 500, balance: -500 },
          ],
    totals: {},
  });
  const financialReports = {
    getTrialBalance: jest.fn(async (q: any) => trial(q.store_id)),
    getBalanceSheet: jest.fn(async (q: any) => ({ store_id: q.store_id ?? null })),
    getIncomeStatement: jest.fn(async (q: any) => ({ store_id: q.store_id ?? null })),
  };
  const org = new OrgConsolidationService(orgPrisma as any, orgScope as any, financialReports as any);
  return { org, orgScope, financialReports };
}

function buildReports() {
  const prisma = {
    consolidation_sessions: {
      findFirst: jest.fn(async () => ({ id: 3, organization_id: 1, fiscal_period_id: 5 })),
    },
    consolidation_adjustments: { findMany: jest.fn(async () => []) },
    stores: {
      findMany: jest.fn(async ({ where }: any) => STORES.filter((s) => s.id === where.id)),
    },
  };
  const storeReports = {
    getTrialBalance: jest.fn(async () => ({ accounts: [], totals: {} })),
    getBalanceSheet: jest.fn(async () => ({})),
    getIncomeStatement: jest.fn(async () => ({})),
  };
  return {
    reports: new ConsolidatedReportsService(prisma as any, storeReports as any),
    prisma,
  };
}

describe('OrgConsolidationService · store of the organization (F9-R6)', () => {
  it('a store of another organization → 404, the operation never runs', async () => {
    const { org, orgScope } = buildOrg();
    const callback = jest.fn();
    await expect(asOrg(() => org.run('555', callback))).rejects.toMatchObject({
      status: 404,
      response: expect.objectContaining({ error_code: 'ORG_STORE_001' }),
    });
    expect(callback).not.toHaveBeenCalled();
    expect(orgScope.runWithStoreContext).not.toHaveBeenCalled();
  });

  it('without store: runs in the organization context, no store permission or pivot store', async () => {
    const { org, orgScope } = buildOrg();
    const result = await asOrg(() => org.run(undefined, async () => 'ok'));
    expect(result).toBe('ok');
    expect(orgScope.runWithStoreContext).not.toHaveBeenCalled();
  });

  it('a store of the organization: runs under that store', async () => {
    const { org, orgScope } = buildOrg();
    await asOrg(() => org.run('12', async () => 'ok'));
    expect(orgScope.runWithStoreContext).toHaveBeenCalledWith(12, expect.any(Function));
  });

  it('the routes use organization permissions, never store:*', () => {
    const proto = OrgConsolidationController.prototype as any;
    const perms = Object.getOwnPropertyNames(proto)
      .filter((name) => name !== 'constructor')
      .flatMap((name) => Reflect.getMetadata('permissions', proto[name]) ?? []);
    expect(perms.length).toBeGreaterThan(10);
    expect(perms.every((p: string) => !p.startsWith('store:'))).toBe(true);
  });
});

describe('ConsolidatedReportsService with the organization source (F9-R8, F9-R9)', () => {
  it('each store passes its store_id to the organization reports', async () => {
    const { org, financialReports } = buildOrg();
    const { reports } = buildReports();
    const result = await asOrg(() => reports.getConsolidatedIncomeStatement(3, org.reportSource()));
    expect(financialReports.getIncomeStatement.mock.calls.map((c) => c[0])).toEqual([
      { fiscal_period_id: 5, store_id: 11 },
      { fiscal_period_id: 5, store_id: 12 },
      { fiscal_period_id: 5 },
    ]);
    expect(result.stores.map((s: any) => [s.store.name, s.statement.store_id])).toEqual([
      ['Tienda Norte', 11],
      ['Tienda Sur', 12],
    ]);
    // Signed by section, not Math.abs: 150 revenue − 130 expenses.
    expect(result.consolidated).toMatchObject({
      revenue: { total: 150 },
      expenses: { total: 130 },
      net_income: 20,
    });
  });

  it('balance sheet: memorandum accounts outside the totals; a credit balance on an asset stays negative', async () => {
    const { org, financialReports } = buildOrg();
    const { reports } = buildReports();
    const all = await asOrg(() => reports.getConsolidatedBalanceSheet(3, org.reportSource()));
    expect(all.consolidated.assets.total).toBe(40);
    expect(all.consolidated.assets.accounts.map((a: any) => a.account_code)).toEqual(['110505']);
    expect(all.consolidated.memorandum_accounts.accounts.map((a: any) => a.account_code)).toEqual([
      '830505',
      '930505',
    ]);

    financialReports.getTrialBalance.mockImplementation(async () => ({
      accounts: [
        { account_id: 1, account_code: '110505', account_type: 'asset', section: 'asset', total_debit: 50, total_credit: 80, balance: -30 },
      ],
      totals: {},
    }));
    const sur = await asOrg(() => reports.getConsolidatedBalanceSheet(3, org.reportSource()));
    expect(sur.consolidated.assets.total).toBe(-30);
  });
});

describe('ConsolidatedReportsService from a store (F9-R10)', () => {
  it('the store panel lists only its own store, never a sibling', async () => {
    const { reports, prisma } = buildReports();
    const result = await RequestContextService.run(
      { user_id: 9, organization_id: 1, store_id: 11, app_type: 'STORE_ADMIN', is_owner: false, is_super_admin: false } as any,
      () => reports.getConsolidatedIncomeStatement(3),
    );
    expect(prisma.stores.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organization_id: 1, id: 11 } }),
    );
    expect(result.stores.map((s: any) => s.store.name)).toEqual(['Tienda Norte']);
  });
});
