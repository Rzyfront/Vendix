import 'reflect-metadata';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { VendixHttpException } from '../../../../common/errors';
import { ConsolidatedReportsService } from './consolidated-reports.service';
import { ConsolidationController } from './consolidation.controller';
import { ConsolidationOrgOnlyGuard } from './consolidation-org-only.guard';

/**
 * R2 / F9-R10 (P0-1 of the F9 review): organization D (fiscal_scope
 * ORGANIZATION) with stores Norte and Sur, one consolidation session and one
 * manual adjustment in each store:
 *   Norte: Caja 250.000 (débito)
 *   Sur:   Caja 1.000.000 (débito)
 * From the store panel the consolidation is never computed nor shown (403);
 * even through the service, store Norte never adds nor sees Sur's adjustment
 * (by amount and by name). The organization still consolidates both.
 */
const NORTE = 10;
const SUR = 20;
const SESSION = { id: 7, organization_id: 1, fiscal_period_id: 3, fiscal_period: { id: 3 } };

const ADJUSTMENTS = [
  {
    id: 1,
    session_id: 7,
    store_id: NORTE,
    account_id: 1,
    debit_amount: 250000,
    credit_amount: 0,
    account: { id: 1, code: '110505', name: 'Caja general' },
    store: { id: NORTE, name: 'Norte' },
  },
  {
    id: 2,
    session_id: 7,
    store_id: SUR,
    account_id: 1,
    debit_amount: 1000000,
    credit_amount: 0,
    account: { id: 1, code: '110505', name: 'Caja general' },
    store: { id: SUR, name: 'Sur' },
  },
];

/** Norte's own trial balance: Caja 500.000 / Capital 500.000. */
const NORTE_TRIAL = {
  accounts: [
    { account_id: 1, account_code: '110505', account_name: 'Caja general', account_type: 'asset', total_debit: 500000, total_credit: 0, balance: 500000 },
    { account_id: 4, account_code: '310505', account_name: 'Capital autorizado', account_type: 'equity', total_debit: 0, total_credit: 500000, balance: -500000 },
  ],
  totals: { total_debit: 500000, total_credit: 500000 },
  meta: null,
};

function buildService() {
  const prisma = {
    consolidation_sessions: { findFirst: jest.fn(async () => SESSION) },
    consolidation_adjustments: {
      findMany: jest.fn(async ({ where }: any) =>
        ADJUSTMENTS.filter(
          (a) =>
            a.session_id === where.session_id &&
            (!('store_id' in where) || a.store_id === where.store_id),
        ),
      ),
    },
    stores: {
      findMany: jest.fn(async ({ where }: any) =>
        [
          { id: NORTE, name: 'Norte' },
          { id: SUR, name: 'Sur' },
        ].filter((s) => where.id == null || s.id === where.id),
      ),
    },
  };
  // The store reports already read only the context store (F1, probe 21).
  const accounting_reports = {
    getTrialBalance: jest.fn(async () => NORTE_TRIAL),
    getBalanceSheet: jest.fn(async () => ({ store: 'Norte' })),
    getIncomeStatement: jest.fn(async () => ({ store: 'Norte' })),
  };
  return {
    service: new ConsolidatedReportsService(prisma as any, accounting_reports as any),
    accounting_reports,
  };
}

const asNorte = <T>(fn: () => Promise<T>) =>
  RequestContextService.run(
    { organization_id: 1, store_id: NORTE, user_id: 9, app_type: 'STORE_ADMIN' } as any,
    fn,
  );

const cajaOf = (accounts: any[]) =>
  accounts.find((a: any) => a.account_code === '110505');

describe('Consolidation from a store (R2 / F9-R10): store A never sees store B', () => {
  it('every store consolidation route answers 403 «La consolidación se ve desde la organización»', () => {
    const guards: unknown[] =
      Reflect.getMetadata(GUARDS_METADATA, ConsolidationController) ?? [];
    expect(guards).toContain(ConsolidationOrgOnlyGuard);

    let error: unknown;
    try {
      new ConsolidationOrgOnlyGuard().canActivate();
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(VendixHttpException);
    const http = error as VendixHttpException;
    expect(http.getStatus()).toBe(403);
    expect(http.getResponse()).toMatchObject({
      error_code: 'CONSOLIDATION_ORG_ONLY',
      message: 'La consolidación se ve desde la organización.',
    });
  });

  it('trial balance: Norte adds its own 250.000 adjustment, never Sur’s 1.000.000, and never names Sur', async () => {
    const { service } = buildService();
    const report = await asNorte(() => service.getConsolidatedTrialBalance(7));

    expect(report.adjustments.map((a: any) => a.store.name)).toEqual(['Norte']);
    expect(cajaOf(report.consolidated.accounts).total_debit).toBe(750000);
    expect(report.consolidated.totals.total_debit).toBe(750000);
    const json = JSON.stringify(report);
    expect(json).not.toContain('Sur');
    expect(json).not.toContain('1000000');
    expect(json).not.toContain('1750000');
  });

  it('balance sheet and income statement: Norte lists only itself and only its adjustment', async () => {
    const { service } = buildService();
    const balance = await asNorte(() => service.getConsolidatedBalanceSheet(7));
    const income = await asNorte(() => service.getConsolidatedIncomeStatement(7));

    for (const report of [balance, income]) {
      expect(report.stores.map((s: any) => s.store.name)).toEqual(['Norte']);
      expect(report.adjustments.map((a: any) => a.store.name)).toEqual(['Norte']);
      const json = JSON.stringify(report);
      expect(json).not.toContain('Sur');
      expect(json).not.toContain('1000000');
    }
    expect(cajaOf(balance.consolidated.assets.accounts).signed_balance).toBe(750000);
    expect(balance.consolidated.assets.total).toBe(750000);
  });

  it('without a store in the context the store source adds no adjustment (fails closed)', async () => {
    const { service } = buildService();
    const report = await RequestContextService.run(
      { organization_id: 1, user_id: 9 } as any,
      () => service.getConsolidatedTrialBalance(7),
    );
    expect(report.adjustments).toEqual([]);
    expect(cajaOf(report.consolidated.accounts).total_debit).toBe(500000);
  });

  it('the organization source still consolidates both adjustments (Norte + Sur)', async () => {
    const { service } = buildService();
    const org_trial = {
      ...NORTE_TRIAL,
      accounts: NORTE_TRIAL.accounts.map((a) => ({
        ...a,
        total_debit: a.total_debit * 2,
        total_credit: a.total_credit * 2,
      })),
    };
    const report = await service.getConsolidatedTrialBalance(7, {
      listStores: async () => [
        { id: NORTE, name: 'Norte' },
        { id: SUR, name: 'Sur' },
      ],
      getTrialBalance: async () => org_trial,
      getBalanceSheet: async () => ({}),
      getIncomeStatement: async () => ({}),
    });
    expect(report.adjustments.map((a: any) => a.store.name)).toEqual(['Norte', 'Sur']);
    expect(cajaOf(report.consolidated.accounts).total_debit).toBe(2250000);
  });

  it('P3-2: an adjustment applies by PUC code to a row merged from another NIT (different account_id)', async () => {
    const { service } = buildService();
    const merged = {
      ...NORTE_TRIAL,
      // `mergeByCode` kept the account_id of the first NIT (99), not 1.
      accounts: NORTE_TRIAL.accounts.map((a) =>
        a.account_code === '110505' ? { ...a, account_id: 99 } : a,
      ),
    };
    const report = await service.getConsolidatedTrialBalance(7, {
      listStores: async () => [],
      getTrialBalance: async () => merged,
      getBalanceSheet: async () => ({}),
      getIncomeStatement: async () => ({}),
    });
    expect(cajaOf(report.consolidated.accounts).total_debit).toBe(500000 + 250000 + 1000000);
  });
});
