import { Injectable } from '@nestjs/common';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  AccountingReportsService,
  ReportSection,
  accountSection,
  signedBySection,
} from '../reports/accounting-reports.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';

/**
 * Where the consolidated reports read their figures (F9-R8): per store and
 * combined. The store panel reads its own store only (F9-R10: a store never
 * adds another store); the organization panel passes its own source, which
 * respects `store_id` (OrgFinancialReportsService).
 */
export interface ConsolidationReportSource {
  /** Stores shown one by one, with their own figures. */
  listStores(organization_id: number): Promise<Array<{ id: number; name: string }>>;
  getTrialBalance(q: { fiscal_period_id: number; store_id?: number }): Promise<any>;
  getBalanceSheet(q: { fiscal_period_id: number; store_id?: number }): Promise<any>;
  getIncomeStatement(q: { fiscal_period_id: number; store_id?: number }): Promise<any>;
  /**
   * Store whose adjustments this source may read (R2 / F9-R10). `undefined`
   * = every adjustment of the session (organization panel); a number = only
   * that store's adjustments, so a store never adds or sees a sibling's.
   */
  adjustmentsStoreId?(): number | undefined;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

const sectionOf = (a: any): ReportSection =>
  a.section ?? accountSection(a.account_code, a.account_type);

/** Signed by the section it is presented in; never `Math.abs` (F9-R8). */
const signed = (a: any) => ({
  ...a,
  signed_balance: signedBySection(sectionOf(a), a.total_debit, a.total_credit),
});

const total = (rows: any[]) =>
  round2(rows.reduce((acc: number, a: any) => acc + a.signed_balance, 0));

@Injectable()
export class ConsolidatedReportsService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly accounting_reports: AccountingReportsService,
  ) {}

  /**
   * Store panel source: the store reports read the store of the context
   * (F1); the per-store list holds that store alone, so a store never shows
   * a sibling's figures as its own (F9-R10).
   */
  private storeSource(): ConsolidationReportSource {
    return {
      listStores: async (organization_id: number) => {
        const store_id = RequestContextService.getStoreId();
        return this.prisma.stores.findMany({
          where: {
            organization_id,
            ...(store_id ? { id: store_id } : { id: -1 }),
          },
          select: { id: true, name: true },
        });
      },
      getTrialBalance: (q) => this.accounting_reports.getTrialBalance(q),
      getBalanceSheet: (q) => this.accounting_reports.getBalanceSheet(q),
      getIncomeStatement: (q) => this.accounting_reports.getIncomeStatement(q),
      // Fails closed: without a store in the context no adjustment matches.
      adjustmentsStoreId: () => RequestContextService.getStoreId() ?? -1,
    };
  }

  private async getSessionWithPeriod(session_id: number) {
    const session = await this.prisma.consolidation_sessions.findFirst({
      where: { id: session_id },
      include: { fiscal_period: true },
    });
    if (!session) {
      throw new VendixHttpException(ErrorCodes.CONSOLIDATION_SESSION_NOT_FOUND);
    }
    return session;
  }

  private async getSessionAdjustments(
    session_id: number,
    source: ConsolidationReportSource,
  ) {
    const store_id = source.adjustmentsStoreId?.();
    return this.prisma.consolidation_adjustments.findMany({
      where: { session_id, ...(store_id !== undefined ? { store_id } : {}) },
      include: {
        account: {
          select: { id: true, code: true, name: true },
        },
        store: {
          select: { id: true, name: true },
        },
      },
    });
  }

  /**
   * Apply consolidation adjustments to a trial balance.
   * For each adjustment, add debit/subtract credit from the matching account
   * balance. P3-2: the match is by PUC code when both sides have it, so an
   * adjustment applies to a row merged by code from several NITs
   * (`mergeByCode` keeps the first `account_id`); else by `account_id`.
   */
  private applyAdjustments(accounts: any[], adjustments: any[]) {
    const adj_map = new Map<
      string,
      { total_debit: number; total_credit: number }
    >();
    const keyOf = (code: string | undefined | null, id: number) =>
      code ? `code:${code}` : `id:${id}`;

    for (const adj of adjustments) {
      const key = keyOf(adj.account?.code, adj.account_id);
      const existing = adj_map.get(key) || {
        total_debit: 0,
        total_credit: 0,
      };
      existing.total_debit += Number(adj.debit_amount);
      existing.total_credit += Number(adj.credit_amount);
      adj_map.set(key, existing);
    }

    return accounts.map((account: any) => {
      const adj = adj_map.get(keyOf(account.account_code, account.account_id));
      if (!adj) return { ...account };

      const adjusted_debit = account.total_debit + adj.total_debit;
      const adjusted_credit = account.total_credit + adj.total_credit;

      return {
        ...account,
        total_debit: adjusted_debit,
        total_credit: adjusted_credit,
        balance: adjusted_debit - adjusted_credit,
      };
    });
  }

  /**
   * Consolidated Trial Balance:
   * 1. Get combined trial balance (no store_id = all stores of the source)
   * 2. Get adjustments for the session
   * 3. Apply adjustments to produce consolidated figures
   */
  async getConsolidatedTrialBalance(
    session_id: number,
    source: ConsolidationReportSource = this.storeSource(),
  ) {
    const session = await this.getSessionWithPeriod(session_id);
    const adjustments = await this.getSessionAdjustments(session_id, source);

    const combined = await source.getTrialBalance({
      fiscal_period_id: session.fiscal_period_id,
    });

    const consolidated_accounts = this.applyAdjustments(
      combined.accounts,
      adjustments,
    );

    const consolidated_totals = consolidated_accounts.reduce(
      (acc: any, item: any) => ({
        total_debit: acc.total_debit + item.total_debit,
        total_credit: acc.total_credit + item.total_credit,
      }),
      { total_debit: 0, total_credit: 0 },
    );

    return {
      session,
      combined: {
        accounts: combined.accounts,
        totals: combined.totals,
        meta: combined.meta,
      },
      adjustments,
      consolidated: {
        accounts: consolidated_accounts,
        totals: consolidated_totals,
      },
    };
  }

  /**
   * Consolidated Balance Sheet:
   * 1. Each store's balance sheet (the source passes and respects store_id)
   * 2. Combined balance sheet
   * 3. Adjustments applied to the combined trial balance, signed by section;
   *    memorandum accounts (8 and 9) never enter the totals (F9-R9).
   */
  async getConsolidatedBalanceSheet(
    session_id: number,
    source: ConsolidationReportSource = this.storeSource(),
  ) {
    const session = await this.getSessionWithPeriod(session_id);
    const adjustments = await this.getSessionAdjustments(session_id, source);

    const stores = await source.listStores(session.organization_id);
    const store_balances = await Promise.all(
      stores.map(async (store) => {
        const balance = await source.getBalanceSheet({
          fiscal_period_id: session.fiscal_period_id,
          store_id: store.id,
        });
        return { store, balance };
      }),
    );

    const combined = await source.getBalanceSheet({
      fiscal_period_id: session.fiscal_period_id,
    });

    const combined_trial = await source.getTrialBalance({
      fiscal_period_id: session.fiscal_period_id,
    });
    const consolidated_accounts = this.applyAdjustments(
      combined_trial.accounts,
      adjustments,
    ).map(signed);

    const assets = consolidated_accounts.filter(
      (a: any) => sectionOf(a) === 'asset',
    );
    const liabilities = consolidated_accounts.filter(
      (a: any) => sectionOf(a) === 'liability',
    );
    const equity = consolidated_accounts.filter(
      (a: any) => sectionOf(a) === 'equity',
    );
    const memorandum = consolidated_accounts.filter(
      (a: any) => sectionOf(a) === 'memorandum',
    );

    const total_assets = total(assets);
    const total_liabilities = total(liabilities);
    const total_equity = total(equity);

    return {
      session,
      stores: store_balances,
      combined,
      adjustments,
      consolidated: {
        assets: { accounts: assets, total: total_assets },
        liabilities: { accounts: liabilities, total: total_liabilities },
        equity: { accounts: equity, total: total_equity },
        memorandum_accounts: {
          note: 'Cuentas de orden (informativas): no suman a los totales ni al cuadre.',
          accounts: memorandum,
        },
        balance_check: {
          total_assets,
          total_liabilities_and_equity: round2(total_liabilities + total_equity),
          is_balanced:
            Math.round((total_assets - total_liabilities - total_equity) * 100) === 0,
        },
      },
    };
  }

  /**
   * Consolidated Income Statement:
   * 1. Each store's income statement (the source passes and respects store_id)
   * 2. Combined income statement
   * 3. Adjustments applied, each line signed by its section (F9-R8)
   */
  async getConsolidatedIncomeStatement(
    session_id: number,
    source: ConsolidationReportSource = this.storeSource(),
  ) {
    const session = await this.getSessionWithPeriod(session_id);
    const adjustments = await this.getSessionAdjustments(session_id, source);

    const stores = await source.listStores(session.organization_id);
    const store_statements = await Promise.all(
      stores.map(async (store) => {
        const statement = await source.getIncomeStatement({
          fiscal_period_id: session.fiscal_period_id,
          store_id: store.id,
        });
        return { store, statement };
      }),
    );

    const combined = await source.getIncomeStatement({
      fiscal_period_id: session.fiscal_period_id,
    });

    const combined_trial = await source.getTrialBalance({
      fiscal_period_id: session.fiscal_period_id,
    });
    const consolidated_accounts = this.applyAdjustments(
      combined_trial.accounts,
      adjustments,
    ).map(signed);

    const revenue_accounts = consolidated_accounts.filter(
      (a: any) => sectionOf(a) === 'revenue',
    );
    const expense_accounts = consolidated_accounts.filter((a: any) =>
      ['operating_expense', 'cost_of_sales', 'production_cost'].includes(
        sectionOf(a),
      ),
    );

    const total_revenue = total(revenue_accounts);
    const total_expenses = total(expense_accounts);

    return {
      session,
      stores: store_statements,
      combined,
      adjustments,
      consolidated: {
        revenue: { accounts: revenue_accounts, total: total_revenue },
        expenses: { accounts: expense_accounts, total: total_expenses },
        net_income: round2(total_revenue - total_expenses),
      },
    };
  }

  /**
   * Detailed elimination report: lists all elimination adjustments
   * with from_store, to_store, account, and amount info
   */
  async getEliminationDetail(session_id: number) {
    const session = await this.getSessionWithPeriod(session_id);

    const ic_transactions =
      await this.prisma.intercompany_transactions.findMany({
        where: { session_id, eliminated: true },
        include: {
          from_store: { select: { id: true, name: true } },
          to_store: { select: { id: true, name: true } },
          account: { select: { id: true, code: true, name: true } },
        },
        orderBy: { eliminated_at: 'desc' },
      });

    const elimination_adjustments =
      await this.prisma.consolidation_adjustments.findMany({
        where: { session_id, type: 'elimination' },
        include: {
          account: { select: { id: true, code: true, name: true } },
          store: { select: { id: true, name: true } },
        },
        orderBy: { created_at: 'desc' },
      });

    const total_eliminated = ic_transactions.reduce(
      (sum: number, txn: any) => sum + Number(txn.amount),
      0,
    );

    return {
      session,
      intercompany_transactions: ic_transactions,
      elimination_adjustments,
      summary: {
        total_transactions_eliminated: ic_transactions.length,
        total_amount_eliminated: total_eliminated,
      },
    };
  }
}
