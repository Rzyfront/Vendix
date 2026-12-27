import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { FiscalScopeService } from '@common/services/fiscal-scope.service';
import {
  StoreVisibilityContext,
  withStoreVisibility,
} from '../../../../common/helpers/store-visibility.helper';
import { resolveStoreVisibilityContext } from '../../../../common/helpers/store-visibility-context';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { rangeCalendarDay } from '../../../../common/utils/store-timezone.util';
import { ReportQueryDto } from './dto/report-query.dto';
import {
  AuxiliaryLedgerQueryDto,
  SubsidiaryLedgerByAccountQueryDto,
  SubsidiaryLedgerByThirdPartyQueryDto,
} from './dto/subsidiary-ledger-query.dto';
import {
  LineBalanceGroup,
  groupAmounts,
  groupLineBalances,
} from '../shared/line-balances.query';
import {
  EntrySource,
  RawQueryClient,
  SourceDocumentResolverService,
} from '../source-documents/source-document-resolver.service';
import {
  thirdPartyExactLineWhere,
  thirdPartyKey,
} from '../third-parties/third-party-search';
import {
  PAYROLL_EXCLUDED_NOTE,
  groupPayrollLines,
  hidesPayrollPeople,
  nonPayrollLineWhere,
} from '../shared/payroll-privacy';
import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  UnpostedDocumentsService,
  UnpostedDocumentType,
} from './unposted-documents.service';

/**
 * Entry statuses every accounting report reads (C-02). «Anular» marks the
 * original `voided` and books its `posted` reversal, so reading both nets the
 * pair to $0 in every report; reading only `posted` left the reversal alone
 * and doubled the effect of the void. Drafts are never read.
 */
export const REPORT_ENTRY_STATUSES: Array<'posted' | 'voided'> = [
  'posted',
  'voided',
];

export type ReportSection =
  | 'asset'
  | 'liability'
  | 'equity'
  | 'revenue'
  | 'operating_expense'
  | 'cost_of_sales'
  | 'production_cost'
  | 'memorandum';

export interface AccountBalanceRow {
  account_id: number | null;
  account_code: string;
  account_name: string;
  account_type: string;
  nature: string;
  section: ReportSection;
  total_debit: number;
  total_credit: number;
  /** Raw debit − credit. */
  balance: number;
  is_synthetic?: boolean;
}

const SECTION_BY_CLASS: Record<string, ReportSection> = {
  '1': 'asset',
  '2': 'liability',
  '3': 'equity',
  '4': 'revenue',
  '5': 'operating_expense',
  '6': 'cost_of_sales',
  '7': 'production_cost',
  '8': 'memorandum',
  '9': 'memorandum',
};

const SECTION_BY_TYPE: Record<string, ReportSection> = {
  asset: 'asset',
  liability: 'liability',
  equity: 'equity',
  revenue: 'revenue',
  expense: 'operating_expense',
};

const CREDIT_SIDE_SECTIONS = new Set<ReportSection>([
  'liability',
  'equity',
  'revenue',
]);

/** PUC class (first digit of the code) decides the section; account_type is the fallback for non-PUC codes. */
export function accountSection(
  code: string | null | undefined,
  account_type?: string | null,
): ReportSection {
  const by_class = SECTION_BY_CLASS[(code ?? '').trim().charAt(0)];
  if (by_class) return by_class;
  return SECTION_BY_TYPE[account_type ?? ''] ?? 'operating_expense';
}

export function isProfitAndLoss(section: ReportSection): boolean {
  return (
    section === 'revenue' ||
    section === 'operating_expense' ||
    section === 'cost_of_sales' ||
    section === 'production_cost'
  );
}

/** Balance with the sign of the account's own nature (never Math.abs). */
export function signedByNature(
  nature: string | null | undefined,
  debit: number,
  credit: number,
): number {
  return round2(nature === 'credit' ? credit - debit : debit - credit);
}

/** Balance with the sign of the statement section it is presented in. */
export function signedBySection(
  section: ReportSection,
  debit: number,
  credit: number,
): number {
  return round2(
    CREDIT_SIDE_SECTIONS.has(section) ? credit - debit : debit - credit,
  );
}

/** FT2 · RT4.1: movimientos que pinta el auxiliar; los saldos siempre salen completos. */
export const AUXILIARY_LEDGER_LINE_LIMIT = 10_000;

const NATURE_LABELS: Record<string, string> = {
  debit: 'Débito',
  credit: 'Crédito',
};

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Día siguiente a una fecha `YYYY-MM-DD` (fin del rango, excluido). */
function nextDay(date: string): Date {
  const day = new Date(date);
  return new Date(day.getTime() + 86_400_000);
}

function sum(values: number[]): number {
  return values.reduce((acc, v) => acc + v, 0);
}

function isZero(value: number): boolean {
  return Math.round(value * 100) === 0;
}

/**
 * F9-R5 / P2-1: under fiscal_scope ORGANIZATION a store report reads the
 * store of each line, `COALESCE(line.store_id, entry.store_id)`, not only the
 * header. `null` = no line filter (fiscal_scope STORE or an organization
 * request), so those reports stay identical.
 */
export function lineStoreOf(ctx: StoreVisibilityContext): number | null {
  return ctx.fiscal_scope === 'ORGANIZATION' && ctx.store_id != null
    ? ctx.store_id
    : null;
}

export function storeLineWhere(
  store_id: number | null,
): Prisma.accounting_entry_linesWhereInput {
  if (store_id == null) return {};
  return {
    OR: [{ store_id }, { store_id: null, entry: { store_id } }],
  };
}

function syntheticEquityLine(name: string, amount: number) {
  return {
    account_id: null,
    account_code: '',
    account_name: name,
    account_type: 'equity',
    nature: 'credit',
    section: 'equity' as ReportSection,
    total_debit: amount < 0 ? round2(-amount) : 0,
    total_credit: amount > 0 ? amount : 0,
    balance: round2(-amount),
    signed_balance: amount,
    is_synthetic: true,
  };
}

@Injectable()
export class AccountingReportsService {
  private readonly logger = new Logger(AccountingReportsService.name);
  /** FT1 · RT1.1: documento origen de los movimientos del auxiliar (sin dependencias). */
  private readonly source_documents = new SourceDocumentResolverService();

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly fiscalScope: FiscalScopeService,
    @Optional()
    private readonly unposted_documents?: UnpostedDocumentsService,
  ) {}

  /**
   * F1 · T1.3 (R4, R7): bajo fiscal_scope ORGANIZATION los reportes de una
   * tienda suman solo sus asientos, nunca los de la tienda hermana ni los de
   * la entidad. En STORE la consulta queda idéntica.
   */
  private async visibleEntries(
    where: Prisma.accounting_entriesWhereInput,
  ): Promise<Prisma.accounting_entriesWhereInput> {
    const ctx = await resolveStoreVisibilityContext(this.fiscalScope);
    const store_id = lineStoreOf(ctx);
    if (store_id == null) {
      return withStoreVisibility(where, 'accounting_entries', ctx);
    }
    // F9-R5: the entries with a line of this store too (a header of another
    // store or of the entity); `visibleLines` keeps only this store's lines.
    const own: Prisma.accounting_entriesWhereInput = {
      OR: [{ store_id }, { accounting_entry_lines: { some: { store_id } } }],
    };
    return Object.keys(where).length === 0 ? own : { AND: [where, own] };
  }

  /**
   * F9-R5 / P2-1: the lines of the visible entries that belong to this store,
   * `COALESCE(line.store_id, entry.store_id)`. A line of a sibling store inside
   * an entry headed by this store never enters a store report.
   */
  private async visibleLines(): Promise<Prisma.accounting_entry_linesWhereInput> {
    return storeLineWhere(
      lineStoreOf(await resolveStoreVisibilityContext(this.fiscalScope)),
    );
  }

  /**
   * Trial Balance: debit/credit by account for one fiscal period. Every class
   * (1-9) is listed, memorandum accounts included (R4 · DT-61): in a trial
   * balance they are complete and they balance on their own contra accounts.
   */
  async getTrialBalance(query: ReportQueryDto) {
    const fiscal_period_id = await this.resolveFiscalPeriod(query);
    const fiscal_period = await this.validateFiscalPeriod(fiscal_period_id);

    const rows = await this.aggregateByAccount({
      fiscal_period_id,
      status: { in: REPORT_ENTRY_STATUSES },
      // store_id filter dropped (phase3-round2): StorePrismaService auto-scopes.
      ...this.dateRangeFilter(query),
    });

    const accounts = rows.map((row) => ({
      ...row,
      signed_balance: signedByNature(row.nature, row.total_debit, row.total_credit),
    }));

    const total_debit = round2(sum(accounts.map((a) => a.total_debit)));
    const total_credit = round2(sum(accounts.map((a) => a.total_credit)));

    return {
      fiscal_period,
      basis: this.reportBasis(fiscal_period, 'period'),
      accounts,
      totals: {
        total_debit,
        total_credit,
        difference: round2(total_debit - total_credit),
        is_balanced: isZero(total_debit - total_credit),
      },
      unposted_documents: await this.unpostedSummary(fiscal_period),
    };
  }

  /**
   * Balance Sheet at the cut-off of the period (C-03): balances accumulate
   * every entry of the entity up to the end of the selected period — not only
   * the period — and the profit or loss not yet carried to equity is shown as
   * equity lines, so assets = liabilities + equity + result of the year.
   * Memorandum accounts (classes 8 and 9) go in their own informative section
   * and never touch the totals or the check (R4 · DT-61).
   */
  async getBalanceSheet(query: ReportQueryDto) {
    const fiscal_period_id = await this.resolveFiscalPeriod(query);
    const fiscal_period = await this.validateFiscalPeriod(fiscal_period_id);

    const entity_filter = fiscal_period.accounting_entity_id
      ? { accounting_entity_id: fiscal_period.accounting_entity_id }
      : {};
    const year = fiscal_period.end_date.getUTCFullYear();
    const year_start = new Date(Date.UTC(year, 0, 1));

    const cumulative = await this.aggregateByAccount({
      ...entity_filter,
      status: { in: REPORT_ENTRY_STATUSES },
      fiscal_period: { end_date: { lte: fiscal_period.end_date } },
    });
    const current_year = cumulative.some((r) => isProfitAndLoss(r.section))
      ? await this.aggregateByAccount({
          ...entity_filter,
          status: { in: REPORT_ENTRY_STATUSES },
          fiscal_period: {
            start_date: { gte: year_start },
            end_date: { lte: fiscal_period.end_date },
          },
        })
      : [];

    const resultOf = (rows: AccountBalanceRow[]) =>
      round2(
        sum(
          rows
            .filter((r) => isProfitAndLoss(r.section))
            .map((r) => r.total_credit - r.total_debit),
        ),
      );
    const current_result = resultOf(current_year);
    const prior_unclosed_result = round2(resultOf(cumulative) - current_result);

    const section = (name: ReportSection) =>
      cumulative
        .filter((r) => r.section === name)
        .map((r) => ({
          ...r,
          signed_balance: signedBySection(name, r.total_debit, r.total_credit),
        }));

    const assets = section('asset');
    const liabilities = section('liability');
    const equity_accounts = section('equity');
    const result_lines = [
      syntheticEquityLine(`Resultado del ejercicio ${year}`, current_result),
      ...(isZero(prior_unclosed_result)
        ? []
        : [
            syntheticEquityLine(
              'Resultados de ejercicios anteriores sin trasladar',
              prior_unclosed_result,
            ),
          ]),
    ];
    const equity = [...equity_accounts, ...result_lines];

    const memorandum = cumulative
      .filter((r) => r.section === 'memorandum')
      .map((r) => ({
        ...r,
        signed_balance: signedByNature(r.nature, r.total_debit, r.total_credit),
      }));

    const total_assets = round2(sum(assets.map((a) => a.signed_balance)));
    const total_liabilities = round2(
      sum(liabilities.map((a) => a.signed_balance)),
    );
    const total_equity = round2(sum(equity.map((a) => a.signed_balance)));
    const total_liabilities_and_equity = round2(total_liabilities + total_equity);

    return {
      fiscal_period,
      basis: this.reportBasis(fiscal_period, 'cumulative'),
      assets: { accounts: assets, total: total_assets },
      liabilities: { accounts: liabilities, total: total_liabilities },
      equity: {
        accounts: equity,
        total: total_equity,
        accounts_total: round2(sum(equity_accounts.map((a) => a.signed_balance))),
      },
      result_of_the_year: {
        year,
        current: current_result,
        prior_unclosed: prior_unclosed_result,
      },
      memorandum_accounts: {
        note: 'Cuentas de orden (informativas): no suman a los totales ni al cuadre.',
        accounts: memorandum,
        total_debit: round2(sum(memorandum.map((a) => a.total_debit))),
        total_credit: round2(sum(memorandum.map((a) => a.total_credit))),
      },
      balance_check: {
        total_assets,
        total_liabilities_and_equity,
        difference: round2(total_assets - total_liabilities_and_equity),
        is_balanced: isZero(total_assets - total_liabilities_and_equity),
      },
      unposted_documents: await this.unpostedSummary(fiscal_period),
    };
  }

  /**
   * Income Statement for one period: revenue (class 4) less cost of sales (6)
   * and production costs (7) gives gross profit; less operating expenses (5)
   * gives the net result. Each line carries the sign of its section, so a
   * debit balance on revenue (returns) reduces revenue instead of adding up.
   */
  async getIncomeStatement(query: ReportQueryDto) {
    const fiscal_period_id = await this.resolveFiscalPeriod(query);
    const fiscal_period = await this.validateFiscalPeriod(fiscal_period_id);

    const rows = await this.aggregateByAccount({
      fiscal_period_id,
      status: { in: REPORT_ENTRY_STATUSES },
      ...this.dateRangeFilter(query),
    });

    const section = (name: ReportSection) => {
      const accounts = rows
        .filter((r) => r.section === name)
        .map((r) => ({
          ...r,
          signed_balance: signedBySection(name, r.total_debit, r.total_credit),
        }));
      return {
        accounts,
        total: round2(sum(accounts.map((a) => a.signed_balance))),
      };
    };

    const revenue = section('revenue');
    const operating_expenses = section('operating_expense');
    const cost_of_sales = section('cost_of_sales');
    const production_costs = section('production_cost');

    const gross_profit = round2(
      revenue.total - cost_of_sales.total - production_costs.total,
    );
    const net_income = round2(gross_profit - operating_expenses.total);
    const expense_accounts = [
      ...operating_expenses.accounts,
      ...cost_of_sales.accounts,
      ...production_costs.accounts,
    ];

    return {
      fiscal_period,
      basis: this.reportBasis(fiscal_period, 'period'),
      revenue,
      cost_of_sales,
      production_costs,
      gross_profit,
      operating_expenses,
      // Kept for existing readers (catalog adapter, AI tools): every cost and
      // expense line (classes 5, 6 and 7) with its section sign.
      expenses: {
        accounts: expense_accounts,
        total: round2(sum(expense_accounts.map((a) => a.signed_balance))),
      },
      net_income,
      unposted_documents: await this.unpostedSummary(fiscal_period),
    };
  }

  /**
   * General Ledger of one account: opening balance carried from every earlier
   * period of the entity, then each line of the period with a running balance
   * signed by the account's nature (C-18).
   */
  async getGeneralLedger(query: ReportQueryDto) {
    if (!query.account_id) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        'Elige la cuenta del libro mayor.',
      );
    }

    const fiscal_period_id = await this.resolveFiscalPeriod(query);
    const fiscal_period = await this.validateFiscalPeriod(fiscal_period_id);

    const account = await this.prisma.chart_of_accounts.findFirst({
      where: { id: query.account_id },
    });

    if (!account) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_001);
    }

    const entity_filter = fiscal_period.accounting_entity_id
      ? { accounting_entity_id: fiscal_period.accounting_entity_id }
      : {};

    // Opening balance: earlier periods, plus the part of this period before
    // `date_from` when the caller narrowed the range.
    // F1: under fiscal_scope ORGANIZATION the opening balance only carries this
    // store's entries, never a sibling store's or the entity's.
    const opening_entries = await this.prisma.accounting_entries.findMany({
      where: await this.visibleEntries({
        ...entity_filter,
        status: { in: REPORT_ENTRY_STATUSES },
        OR: [
          { fiscal_period: { end_date: { lt: fiscal_period.start_date } } },
          ...(query.date_from
            ? [
                {
                  fiscal_period_id,
                  entry_date: { lt: new Date(rangeCalendarDay(query.date_from)) },
                },
              ]
            : []),
        ],
      }),
      select: { id: true },
    });
    let opening_balance = 0;
    if (opening_entries.length > 0) {
      const opening = await this.prisma.accounting_entry_lines.aggregate({
        where: {
          account_id: account.id,
          entry_id: { in: opening_entries.map((e) => e.id) },
          ...(await this.visibleLines()),
        },
        _sum: { debit_amount: true, credit_amount: true },
      });
      opening_balance = signedByNature(
        account.nature,
        Number(opening._sum.debit_amount ?? 0),
        Number(opening._sum.credit_amount ?? 0),
      );
    }

    const entries = await this.prisma.accounting_entries.findMany({
      where: await this.visibleEntries({
        fiscal_period_id,
        status: { in: REPORT_ENTRY_STATUSES },
        // store_id filter dropped (phase3-round2): StorePrismaService auto-scopes.
        ...this.dateRangeFilter(query),
      }),
      select: { id: true },
    });

    const entry_ids = entries.map((e) => e.id);

    const lines =
      entry_ids.length === 0
        ? []
        : await this.prisma.accounting_entry_lines.findMany({
            where: {
              account_id: account.id,
              entry_id: { in: entry_ids },
              ...(await this.visibleLines()),
            },
            include: {
              entry: {
                select: {
                  id: true,
                  entry_number: true,
                  entry_date: true,
                  description: true,
                  entry_type: true,
                  status: true,
                  store: { select: { id: true, name: true } },
                },
              },
            },
            orderBy: [{ entry: { entry_date: 'asc' } }, { id: 'asc' }],
          });

    let running_balance = opening_balance;
    const ledger_lines = lines.map((line) => {
      const debit = Number(line.debit_amount);
      const credit = Number(line.credit_amount);
      running_balance = round2(
        running_balance + signedByNature(account.nature, debit, credit),
      );

      return {
        line_id: line.id,
        entry_id: line.entry_id,
        entry_number: line.entry.entry_number,
        entry_date: line.entry.entry_date,
        entry_description: line.entry.description,
        entry_type: line.entry.entry_type,
        entry_status: line.entry.status,
        store: line.entry.store,
        line_description: line.description,
        third_party_name: line.third_party_name,
        debit_amount: debit,
        credit_amount: credit,
        running_balance,
      };
    });

    const total_debit = round2(sum(ledger_lines.map((l) => l.debit_amount)));
    const total_credit = round2(sum(ledger_lines.map((l) => l.credit_amount)));

    return {
      fiscal_period,
      basis: this.reportBasis(fiscal_period, 'period'),
      account: {
        id: account.id,
        code: account.code,
        name: account.name,
        account_type: account.account_type,
        nature: account.nature,
      },
      opening_balance,
      lines: ledger_lines,
      totals: {
        total_debit,
        total_credit,
        final_balance: running_balance,
      },
      closing_balance: running_balance,
      unposted_documents: await this.unpostedSummary(fiscal_period),
    };
  }

  /**
   * «Documentos sin asiento» of the period (RQ6.8): the downloadable list the
   * reports' notice links to. Paginated with `page` / `limit`.
   */
  async getUnpostedDocuments(
    query: ReportQueryDto & { type?: UnpostedDocumentType },
  ) {
    const fiscal_period_id = await this.resolveFiscalPeriod(query);
    const fiscal_period = await this.validateFiscalPeriod(fiscal_period_id);
    if (!this.unposted_documents) {
      throw new VendixHttpException(ErrorCodes.ACC_VALIDATE_001);
    }
    const range = { from: fiscal_period.start_date, to: fiscal_period.end_date };
    const [documents, summary] = await Promise.all([
      this.unposted_documents.list({ ...range, type: query.type }),
      this.unposted_documents.summarize(range),
    ]);
    const limit = query.limit ?? 100;
    const page = query.page ?? 1;
    return {
      fiscal_period,
      summary,
      data: documents.slice((page - 1) * limit, page * limit),
      meta: { total: documents.length, page, limit },
    };
  }

  /**
   * Sums debit and credit per account over the entries matching `entry_where`
   * (always read through the store-scoped client first, so tenant scoping is
   * kept) and classifies each account by its PUC class. F1: the store filter
   * applies here, so the trial balance, the balance sheet (cumulative and
   * current year) and the income statement never add a sibling store's rows.
   */
  private async aggregateByAccount(
    entry_where: Prisma.accounting_entriesWhereInput,
  ): Promise<AccountBalanceRow[]> {
    const entries = await this.prisma.accounting_entries.findMany({
      where: await this.visibleEntries(entry_where),
      select: { id: true },
    });
    if (entries.length === 0) return [];

    const lines = await this.prisma.accounting_entry_lines.groupBy({
      by: ['account_id'],
      where: {
        entry_id: { in: entries.map((e) => e.id) },
        ...(await this.visibleLines()),
      },
      _sum: { debit_amount: true, credit_amount: true },
    });
    if (lines.length === 0) return [];

    const accounts: Array<{
      id: number;
      code: string;
      name: string;
      account_type: string;
      nature: string;
    }> = await this.prisma.chart_of_accounts.findMany({
      where: { id: { in: lines.map((l) => l.account_id) } },
      select: {
        id: true,
        code: true,
        name: true,
        account_type: true,
        nature: true,
      },
    });
    const account_map = new Map(accounts.map((a) => [a.id, a]));

    return lines
      .map((line) => {
        const account = account_map.get(line.account_id);
        const total_debit = round2(Number(line._sum.debit_amount ?? 0));
        const total_credit = round2(Number(line._sum.credit_amount ?? 0));
        const code = account?.code ?? '';
        return {
          account_id: line.account_id,
          account_code: code,
          account_name: account?.name ?? '',
          account_type: account?.account_type ?? '',
          nature: account?.nature ?? '',
          section: accountSection(code, account?.account_type),
          total_debit,
          total_credit,
          balance: round2(total_debit - total_credit),
        };
      })
      .sort((a, b) => a.account_code.localeCompare(b.account_code));
  }

  private dateRangeFilter(
    query: ReportQueryDto,
  ): Prisma.accounting_entriesWhereInput {
    if (!query.date_from && !query.date_to) return {};
    return {
      entry_date: {
        ...(query.date_from && { gte: new Date(rangeCalendarDay(query.date_from)) }),
        ...(query.date_to && { lte: new Date(rangeCalendarDay(query.date_to)) }),
      },
    };
  }

  /** LC11: every report states what it read. */
  private reportBasis(
    period: { id: number; name: string; accounting_entity_id: number | null; start_date: Date; end_date: Date },
    mode: 'period' | 'cumulative',
  ) {
    return {
      accounting_entity_id: period.accounting_entity_id,
      fiscal_period_id: period.id,
      fiscal_period_name: period.name,
      mode,
      from_date: mode === 'period' ? period.start_date : null,
      cut_off_date: period.end_date,
      included_statuses: [...REPORT_ENTRY_STATUSES],
    };
  }

  private async unpostedSummary(period: {
    start_date: Date;
    end_date: Date;
  }) {
    if (!this.unposted_documents) return null;
    try {
      return await this.unposted_documents.summarize({
        from: period.start_date,
        to: period.end_date,
      });
    } catch (error) {
      this.logger.warn(
        `Unposted documents summary failed: ${(error as Error).message}`,
      );
      return null;
    }
  }

  private async validateFiscalPeriod(fiscal_period_id: number) {
    const period = await this.prisma.fiscal_periods.findFirst({
      where: { id: fiscal_period_id },
    });

    if (!period) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_003);
    }

    return period;
  }

  /**
   * Resolves which `fiscal_period_id` to scope the report to.
   *
   * Behavior (in priority order):
   *  1. If the caller sent `fiscal_period_id` explicitly, return it
   *     as-is. The downstream `validateFiscalPeriod` will 400 if it
   *     doesn't exist (no behavior change vs. pre-QUI-722).
   *  2. If `fiscal_period_id` is omitted and BOTH `date_from` AND
   *     `date_to` are present, find the unique period whose
   *     `[start_date, end_date]` interval CONTAINS the entire range.
   *     If 0 or multiple periods match → 400 (avoid silently picking
   *     the wrong one).
   *  3. If `fiscal_period_id` is omitted and dates are absent or
   *     partial → 400 with a clear, accionable message so the
   *     caller knows what to send.
   *
   * Rationale: the catalog UI on `/admin/reports/...` doesn't have a
   * fiscal-period picker, and the previous code rejected all those
   * catalogs with a hard 400. This helper keeps the existing
   * explicit-invocation case working (still validated) and only
   * **adds** a safe inference path for explicit date ranges.
   */
  private async resolveFiscalPeriod(query: ReportQueryDto): Promise<number> {
    if (query.fiscal_period_id != null) {
      return query.fiscal_period_id;
    }

    if (!query.date_from || !query.date_to) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        'Provide fiscal_period_id, or both date_from and date_to so the period can be inferred.',
      );
    }

    const inferred = await this.prisma.fiscal_periods.findMany({
      where: {
        start_date: { lte: new Date(rangeCalendarDay(query.date_from)) },
        end_date: { gte: new Date(rangeCalendarDay(query.date_to)) },
        status: 'open',
      },
      select: { id: true, name: true, start_date: true, end_date: true },
      orderBy: { end_date: 'desc' },
    });

    if (inferred.length === 0) {
      this.logger.warn(
        `fiscal_period_id inference: no open period contains [${query.date_from}, ${query.date_to}]`,
      );
      throw new VendixHttpException(
        ErrorCodes.ACC_FIND_003,
        `No fiscal period contains the requested range [${query.date_from}, ${query.date_to}]. Pass fiscal_period_id explicitly.`,
      );
    }

    if (inferred.length > 1) {
      this.logger.warn(
        `fiscal_period_id inference: ${inferred.length} periods match range [${query.date_from}, ${query.date_to}]; refusing to pick`,
      );
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        `Range [${query.date_from}, ${query.date_to}] matches ${inferred.length} fiscal periods; pass fiscal_period_id explicitly to disambiguate.`,
      );
    }

    this.logger.log(
      `fiscal_period_id inferred as ${inferred[0].id} (${inferred[0].name}) from range [${query.date_from}, ${query.date_to}]`,
    );
    return inferred[0].id;
  }

  /**
   * Libro auxiliar jerárquico por rango de cuenta (arts. 48-55 C.Co: libro
   * auxiliar obligatorio para comerciantes). Resuelve la cuenta padre por
   * `account_code` y agrega TODAS sus hijas directas vía
   * `chart_of_accounts.parent_id` (jerarquía ya existente, sin migración).
   *
   * Signo por naturaleza (C3, commit 7739c9ba — reusa el mismo criterio, NO
   * Math.abs): cuentas credit-nature muestran CR - DR; debit-nature muestran
   * DR - CR. Un saldo contrario a naturaleza queda negativo a propósito para
   * que el contador lo detecte.
   */
  async getSubsidiaryLedgerByAccountRange(
    query: SubsidiaryLedgerByAccountQueryDto,
  ) {
    const parent_account = await this.prisma.chart_of_accounts.findFirst({
      where: { code: query.account_code },
    });

    if (!parent_account) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_001);
    }

    const children = await this.prisma.chart_of_accounts.findMany({
      where: { parent_id: parent_account.id },
      orderBy: { code: 'asc' },
    });

    const account_ids = [parent_account.id, ...children.map((c) => c.id)];

    const entry_where: Prisma.accounting_entriesWhereInput = {
      status: { in: REPORT_ENTRY_STATUSES },
      // Cada extremo vale por sí solo: «hasta el 30» sin fecha inicial también
      // debe cortar.
      ...((query.date_from || query.date_to) && {
        entry_date: {
          ...(query.date_from && { gte: new Date(rangeCalendarDay(query.date_from)) }),
          ...(query.date_to && { lte: new Date(rangeCalendarDay(query.date_to)) }),
        },
      }),
    };

    const entries = await this.prisma.accounting_entries.findMany({
      where: await this.visibleEntries(entry_where),
      select: { id: true },
    });
    const entry_ids = entries.map((e) => e.id);

    const signedBalance = (nature: string, debit: number, credit: number) =>
      nature === 'credit' ? credit - debit : debit - credit;

    if (entry_ids.length === 0) {
      const accounts = [parent_account, ...children].map((a: any) => ({
        account_id: a.id,
        account_code: a.code,
        account_name: a.name,
        account_type: a.account_type,
        nature: a.nature,
        is_parent: a.id === parent_account.id,
        lines: [],
        total_debit: 0,
        total_credit: 0,
        closing_balance: 0,
      }));
      return {
        parent_account: {
          id: parent_account.id,
          code: parent_account.code,
          name: parent_account.name,
        },
        accounts,
        grand_total: { total_debit: 0, total_credit: 0, closing_balance: 0 },
      };
    }

    const found_lines = await this.prisma.accounting_entry_lines.findMany({
      where: {
        account_id: { in: account_ids },
        entry_id: { in: entry_ids },
        ...(await this.visibleLines()),
      },
      include: {
        entry: {
          select: {
            id: true,
            entry_number: true,
            entry_date: true,
            description: true,
            entry_type: true,
            source_type: true,
            source_document_type: true,
            store: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { entry: { entry_date: 'asc' } },
    });

    const account_map = new Map(
      [parent_account, ...children].map((a: any) => [a.id, a]),
    );
    const lines = hidesPayrollPeople()
      ? groupPayrollLines<(typeof found_lines)[number]>(
          found_lines,
          (line) => line.entry,
          (line) => account_map.get(line.account_id)?.code,
        )
      : found_lines;

    // Running balance independiente por cuenta (padre e hijas no se mezclan).
    const running_balance_by_account = new Map<number, number>();
    const lines_by_account = new Map<number, any[]>();

    for (const line of lines) {
      const account: any = account_map.get(line.account_id);
      const debit = Number(line.debit_amount);
      const credit = Number(line.credit_amount);
      const prev_balance = running_balance_by_account.get(line.account_id) ?? 0;
      const delta = signedBalance(account.nature, debit, credit);
      const running_balance = prev_balance + delta;
      running_balance_by_account.set(line.account_id, running_balance);

      const bucket = lines_by_account.get(line.account_id) ?? [];
      bucket.push({
        line_id: line.id,
        entry_id: line.entry_id,
        entry_number: line.entry.entry_number,
        entry_date: line.entry.entry_date,
        entry_description: line.entry.description,
        entry_type: line.entry.entry_type,
        store: line.entry.store,
        line_description: line.description,
        debit_amount: debit,
        credit_amount: credit,
        third_party_id: line.third_party_id,
        third_party_type: line.third_party_type,
        third_party_name: line.third_party_name,
        third_party_tax_id: line.third_party_tax_id,
        running_balance,
      });
      lines_by_account.set(line.account_id, bucket);
    }

    let grand_total_debit = 0;
    let grand_total_credit = 0;
    let grand_total_balance = 0;

    const accounts = [parent_account, ...children].map((a: any) => {
      const account_lines = lines_by_account.get(a.id) ?? [];
      const total_debit = account_lines.reduce(
        (sum, l) => sum + l.debit_amount,
        0,
      );
      const total_credit = account_lines.reduce(
        (sum, l) => sum + l.credit_amount,
        0,
      );
      const closing_balance = running_balance_by_account.get(a.id) ?? 0;

      grand_total_debit += total_debit;
      grand_total_credit += total_credit;
      grand_total_balance += closing_balance;

      return {
        account_id: a.id,
        account_code: a.code,
        account_name: a.name,
        account_type: a.account_type,
        nature: a.nature,
        is_parent: a.id === parent_account.id,
        lines: account_lines,
        total_debit,
        total_credit,
        closing_balance,
      };
    });

    return {
      parent_account: {
        id: parent_account.id,
        code: parent_account.code,
        name: parent_account.name,
      },
      accounts,
      grand_total: {
        total_debit: grand_total_debit,
        total_credit: grand_total_credit,
        closing_balance: grand_total_balance,
      },
    };
  }

  /**
   * Libro auxiliar por tercero: todas las líneas cuyo snapshot histórico
   * (third_party_id/type, columnas M1+M2) coincide con el tercero solicitado.
   * Fidelidad histórica: el nombre/NIT mostrado es el snapshot GUARDADO en la
   * línea al momento del asiento, nunca releído desde customers/suppliers/
   * employees (exigencia exógena art. 631 ET — el NIT histórico no muta).
   */
  async getSubsidiaryLedgerByThirdParty(
    query: SubsidiaryLedgerByThirdPartyQueryDto,
  ) {
    const entry_where: Prisma.accounting_entriesWhereInput = {
      status: { in: REPORT_ENTRY_STATUSES },
      ...((query.date_from || query.date_to) && {
        entry_date: {
          ...(query.date_from && { gte: new Date(rangeCalendarDay(query.date_from)) }),
          ...(query.date_to && { lte: new Date(rangeCalendarDay(query.date_to)) }),
        },
      }),
    };

    const entries = await this.prisma.accounting_entries.findMany({
      where: await this.visibleEntries(entry_where),
      select: { id: true },
    });
    const entry_ids = entries.map((e) => e.id);

    if (entry_ids.length === 0) {
      return {
        third_party: {
          type: query.third_party_type,
          id: query.third_party_id,
          name: null,
          tax_id: null,
        },
        lines: [],
        totals: { total_debit: 0, total_credit: 0, final_balance: 0 },
      };
    }

    const lines = await this.prisma.accounting_entry_lines.findMany({
      where: {
        third_party_type: query.third_party_type,
        third_party_id: query.third_party_id,
        entry_id: { in: entry_ids },
        ...(await this.visibleLines()),
      },
      include: {
        account: true,
        entry: {
          select: {
            id: true,
            entry_number: true,
            entry_date: true,
            description: true,
            entry_type: true,
            store: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { entry: { entry_date: 'asc' } },
    });

    const signedBalance = (nature: string, debit: number, credit: number) =>
      nature === 'credit' ? credit - debit : debit - credit;

    let running_balance = 0;
    let snapshot_name: string | null = null;
    let snapshot_tax_id: string | null = null;

    const ledger_lines = lines.map((line: any) => {
      const debit = Number(line.debit_amount);
      const credit = Number(line.credit_amount);
      running_balance += signedBalance(line.account.nature, debit, credit);

      // Última ocurrencia no nula gana — el snapshot puede variar levemente
      // entre líneas antiguas (p.ej. mayúsculas) pero refleja siempre lo
      // guardado, nunca un lookup en vivo.
      if (line.third_party_name) snapshot_name = line.third_party_name;
      if (line.third_party_tax_id) snapshot_tax_id = line.third_party_tax_id;

      return {
        line_id: line.id,
        entry_id: line.entry_id,
        entry_number: line.entry.entry_number,
        entry_date: line.entry.entry_date,
        entry_description: line.entry.description,
        entry_type: line.entry.entry_type,
        store: line.entry.store,
        account_id: line.account.id,
        account_code: line.account.code,
        account_name: line.account.name,
        line_description: line.description,
        debit_amount: debit,
        credit_amount: credit,
        third_party_name: line.third_party_name,
        third_party_tax_id: line.third_party_tax_id,
        running_balance,
      };
    });

    const totals = ledger_lines.reduce(
      (acc, l) => ({
        total_debit: acc.total_debit + l.debit_amount,
        total_credit: acc.total_credit + l.credit_amount,
      }),
      { total_debit: 0, total_credit: 0 },
    );

    return {
      third_party: {
        type: query.third_party_type,
        id: query.third_party_id,
        name: snapshot_name,
        tax_id: snapshot_tax_id,
      },
      lines: ledger_lines,
      totals: {
        ...totals,
        final_balance: running_balance,
      },
    };
  }

  /**
   * FT2 · RT4.1: libro auxiliar por cuenta (con subcuentas) y por tercero,
   * combinables. Por cuenta: saldo inicial (antes de `date_from`), cada
   * movimiento con su documento origen enlazado y su tercero, y saldo final
   * = inicial + débitos − créditos según la naturaleza de la cuenta (en las
   * crédito, inicial + créditos − débitos). Los saldos salen de la misma
   * consulta agrupada del auxiliar por tercero de la exógena (TQ5.10).
   */
  async getAuxiliaryLedger(query: AuxiliaryLedgerQueryDto) {
    const account_code = query.account_code?.trim() || null;
    const third_party = query.third_party?.trim() || null;
    const cost_center_code = query.cost_center?.trim().toUpperCase() || null;
    if (!account_code && !third_party && !cost_center_code) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        'Elige una cuenta, un tercero o un centro de costo para ver el libro auxiliar.',
      );
    }

    let filter_account: { code: string; name: string } | null = null;
    let account_ids: number[] | null = null;
    if (account_code) {
      const accounts = await this.prisma.chart_of_accounts.findMany({
        where: { code: { startsWith: account_code } },
        select: { id: true, code: true, name: true },
        orderBy: { code: 'asc' },
      });
      if (accounts.length === 0) {
        throw new VendixHttpException(
          ErrorCodes.ACC_FIND_001,
          `No existe la cuenta ${account_code} en el plan de cuentas.`,
        );
      }
      const own = accounts.find((a) => a.code === account_code) ?? accounts[0];
      filter_account = { code: own.code, name: own.name };
      account_ids = accounts.map((a) => a.id);
    }

    const from = query.date_from ? new Date(rangeCalendarDay(query.date_from)) : null;
    const to = query.date_to ? nextDay(rangeCalendarDay(query.date_to)) : null;

    const entry_where = await this.visibleEntries({
      status: { in: REPORT_ENTRY_STATUSES },
    });
    const line_conditions: Prisma.accounting_entry_linesWhereInput[] = [
      await this.visibleLines(),
    ];
    if (account_ids) line_conditions.push({ account_id: { in: account_ids } });
    if (third_party) line_conditions.push(thirdPartyExactLineWhere(third_party));
    // Filtrar por una persona diría cuánto gana, aunque su nombre no salga.
    const excludes_payroll = !!third_party && hidesPayrollPeople();
    if (excludes_payroll) line_conditions.push(nonPayrollLineWhere());
    // FV6 fix1 (P-FV6.2 = A): solo las líneas de ese centro de costo.
    let cost_center_info: { code: string; name: string } | null = null;
    if (cost_center_code) {
      line_conditions.push({ cost_center: { code: cost_center_code } });
      const center = await this.prisma.cost_centers.findFirst({
        where: { code: cost_center_code },
        select: { code: true, name: true },
      });
      cost_center_info = center ?? { code: cost_center_code, name: cost_center_code };
    }
    const line_where: Prisma.accounting_entry_linesWhereInput = { AND: line_conditions };

    const [groups, movement_lines] = await Promise.all([
      groupLineBalances(this.prisma as any, { entry_where, line_where, from, to }),
      this.prisma.accounting_entry_lines.findMany({
        where: {
          AND: [
            line_where,
            {
              entry: {
                ...entry_where,
                entry_date: { ...(from && { gte: from }), ...(to && { lt: to }) },
              },
            },
          ],
        },
        include: {
          account: { select: { id: true, code: true, name: true, nature: true } },
          store: { select: { id: true, name: true } },
          cost_center: { select: { code: true, name: true } },
          entry: {
            select: {
              id: true,
              entry_number: true,
              entry_date: true,
              description: true,
              entry_type: true,
              status: true,
              source_type: true,
              source_id: true,
              source_document_type: true,
              source_document_id: true,
              source_reference: true,
              reversal_of_entry_id: true,
              store: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: [{ entry: { entry_date: 'asc' } }, { entry_id: 'asc' }, { id: 'asc' }],
        take: AUXILIARY_LEDGER_LINE_LIMIT + 1,
      }),
    ]);

    const lines_truncated = movement_lines.length > AUXILIARY_LEDGER_LINE_LIMIT;
    const read_lines = lines_truncated
      ? movement_lines.slice(0, AUXILIARY_LEDGER_LINE_LIMIT)
      : movement_lines;
    const shown_lines = hidesPayrollPeople()
      ? groupPayrollLines<(typeof read_lines)[number]>(
          read_lines,
          (line) => line.entry,
          (line) => line.account.code,
        )
      : read_lines;

    // Accounts of the report: every account with an opening balance or movement.
    const group_account_ids = [
      ...new Set([...groups.opening, ...groups.movement].map((g) => g.account_id)),
    ];
    const accounts = group_account_ids.length
      ? await this.prisma.chart_of_accounts.findMany({
          where: { id: { in: group_account_ids } },
          select: { id: true, code: true, name: true, nature: true },
        })
      : [];

    const sumBy = (rows: LineBalanceGroup[]) => {
      const totals = new Map<number, { debit: number; credit: number }>();
      for (const row of rows) {
        const amounts = groupAmounts(row);
        const t = totals.get(row.account_id) ?? { debit: 0, credit: 0 };
        t.debit += amounts.debit;
        t.credit += amounts.credit;
        totals.set(row.account_id, t);
      }
      return totals;
    };
    const opening_by_account = sumBy(groups.opening);
    const movement_by_account = sumBy(groups.movement);

    const sources = await this.entrySources(shown_lines.map((l: any) => l.entry));

    let third_party_info: { name: string | null; tax_id: string | null; display: string | null } | null =
      null;
    if (third_party) {
      const named = [...groups.movement, ...groups.opening].find(
        (g) => g.third_party_name || g.third_party_tax_id,
      );
      const tax_id = thirdPartyKey(named?.third_party_tax_id, null) || null;
      const name = named?.third_party_name ?? (tax_id ? null : third_party);
      third_party_info = {
        name,
        tax_id,
        display: [name, tax_id ? `NIT ${tax_id}` : null].filter(Boolean).join(' · ') || third_party,
      };
    }

    const sections = accounts
      .sort((a, b) => a.code.localeCompare(b.code))
      .map((account) => {
        const opening = opening_by_account.get(account.id) ?? { debit: 0, credit: 0 };
        const movement = movement_by_account.get(account.id) ?? { debit: 0, credit: 0 };
        const opening_balance = signedByNature(account.nature, opening.debit, opening.credit);
        const closing_balance = round2(
          opening_balance + signedByNature(account.nature, movement.debit, movement.credit),
        );
        let running = opening_balance;
        const lines = shown_lines
          .filter((line: any) => line.account_id === account.id)
          .map((line: any) => {
            const debit = Number(line.debit_amount);
            const credit = Number(line.credit_amount);
            running = round2(running + signedByNature(account.nature, debit, credit));
            return {
              entry_id: line.entry.id,
              entry_number: line.entry.entry_number,
              entry_date: line.entry.entry_date,
              entry_description: line.entry.description,
              line_description: line.description,
              // FV2 · TV2 (aditivo): tipo y estado legibles del asiento y
              // documento/DV del tercero, para la exportación de Vex (RT3).
              entry_type_label: this.source_documents.entryTypeLabel(
                line.entry.entry_type,
                line.entry.source_type,
              ),
              status_label: this.source_documents.entryStatusLabel(line.entry.status),
              source_reference: line.entry.source_reference ?? null,
              source: sources.get(line.entry.id) ?? null,
              third_party_name: line.third_party_name,
              third_party_tax_id: line.third_party_tax_id,
              third_party_document_type: line.third_party_document_type ?? null,
              third_party_dv: line.third_party_dv ?? null,
              third_party_display: this.source_documents.thirdPartyDisplay(line),
              store_name: line.store?.name ?? line.entry.store?.name ?? null,
              cost_center_name: line.cost_center?.name ?? null,
              debit_amount: debit,
              credit_amount: credit,
              running_balance: running,
            };
          });
        return {
          account_code: account.code,
          account_name: account.name,
          nature: account.nature,
          nature_label: NATURE_LABELS[account.nature] ?? 'Débito',
          opening_balance,
          total_debit: round2(movement.debit),
          total_credit: round2(movement.credit),
          closing_balance,
          lines,
        };
      });

    return {
      account: filter_account,
      third_party: third_party_info,
      cost_center: cost_center_info,
      date_from: query.date_from ?? null,
      date_to: query.date_to ?? null,
      accounts: sections,
      totals: {
        opening_balance: round2(sum(sections.map((s) => s.opening_balance))),
        total_debit: round2(sum(sections.map((s) => s.total_debit))),
        total_credit: round2(sum(sections.map((s) => s.total_credit))),
        closing_balance: round2(sum(sections.map((s) => s.closing_balance))),
      },
      lines_truncated,
      line_limit: AUXILIARY_LEDGER_LINE_LIMIT,
      ...(excludes_payroll && { privacy_note: PAYROLL_EXCLUDED_NOTE }),
    };
  }

  /** Documento origen de cada asiento (FT1), sin N+1: una consulta por tipo. */
  private async entrySources(entries: any[]): Promise<Map<number, EntrySource>> {
    const organization_id = RequestContextService.getContext()?.organization_id;
    const unique = [...new Map(entries.map((e) => [e.id, e])).values()];
    if (!organization_id || unique.length === 0) return new Map();
    return this.source_documents.describeEntries(
      this.prisma as unknown as RawQueryClient,
      organization_id,
      unique,
    );
  }
}
