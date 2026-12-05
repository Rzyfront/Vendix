import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';

import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { OrganizationPrismaService } from '../../../../prisma/services/organization-prisma.service';
import {
  FiscalScopeService,
  OrganizationFiscalScope,
} from '@common/services/fiscal-scope.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import {
  AccountBalanceRow,
  REPORT_ENTRY_STATUSES,
  ReportSection,
  accountSection,
  isProfitAndLoss,
  signedByNature,
  signedBySection,
} from '../../../store/accounting/reports/accounting-reports.service';
import {
  OrgFinancialReportQueryDto,
  OrgEstablishmentFilter,
} from '../dto/org-financial-report-query.dto';

/**
 * F9 (R1 · DT-14): which books a report of the organization reads.
 *  - `establishment`: one store (or «Sin establecimiento (organización)»)
 *    inside the books of the entity.
 *  - `entity`: the books of one accounting entity (name + NIT).
 *  - `management_consolidated`: every entity of an organization under
 *    fiscal_scope STORE added together («Consolidación (de gestión)»).
 */
export type OrgReportScope =
  | 'establishment'
  | 'entity'
  | 'management_consolidated';

export const NO_ESTABLISHMENT_LABEL = 'Sin establecimiento (organización)';
export const ALL_ESTABLISHMENTS_LABEL = 'Todos (consolidado)';
export const MANAGEMENT_CONSOLIDATED_LABEL = 'Consolidación (de gestión)';

type ReportKind =
  | 'trial_balance'
  | 'balance_sheet'
  | 'income_statement'
  | 'general_ledger';

const REPORT_TITLES: Record<ReportKind, { entity: string; establishment: string }> = {
  trial_balance: {
    entity: 'Balance de prueba',
    establishment: 'Balance de prueba por establecimiento',
  },
  balance_sheet: {
    entity: 'Estado de situación financiera',
    establishment: 'Estado de situación por establecimiento (de gestión)',
  },
  income_statement: {
    entity: 'Estado de resultados',
    establishment: 'Estado de resultados por establecimiento',
  },
  general_ledger: {
    entity: 'Libro mayor',
    establishment: 'Libro mayor por establecimiento',
  },
};

export interface OrgReportMeta {
  scope: OrgReportScope;
  fiscal_scope: OrganizationFiscalScope;
  /** `store` = one store, `none` = without store, `all` = every store. */
  establishment: 'store' | 'none' | 'all';
  store_name: string | null;
  entity_name: string | null;
  entity_tax_id: string | null;
  scope_label: string;
  title: string;
}

interface ResolvedScope {
  organization_id: number;
  fiscal_scope: OrganizationFiscalScope;
  scope: OrgReportScope;
  fiscal_period: {
    id: number;
    name: string;
    start_date: Date;
    end_date: Date;
    accounting_entity_id: number | null;
  } & Record<string, unknown>;
  /** organization + entity filter shared by every view of this request. */
  entity_where: Prisma.accounting_entriesWhereInput;
  /** Entries of the selected period (period mode). */
  period_where: Prisma.accounting_entriesWhereInput;
  /** COALESCE(line.store_id, entry.store_id) filter on the lines. */
  line_where: Prisma.accounting_entry_linesWhereInput;
  establishment: OrgEstablishmentFilter | null;
  store_name: string | null;
  entity_name: string | null;
  entity_tax_id: string | null;
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function sum(values: number[]): number {
  return values.reduce((acc, v) => acc + v, 0);
}

function isZero(value: number): boolean {
  return Math.round(value * 100) === 0;
}

/**
 * F9-R5: the store of a line is `COALESCE(line.store_id, entry.store_id)`.
 * A number keeps the lines of that store; `'none'` keeps the lines without a
 * store on either side («Sin establecimiento (organización)»); `null` keeps
 * every line. Store views + «Sin establecimiento» partition the lines of the
 * entity, so they always add up to the consolidated figures (F9-R3).
 */
export function establishmentLineWhere(
  establishment: OrgEstablishmentFilter | null,
): Prisma.accounting_entry_linesWhereInput {
  if (establishment == null) return {};
  if (establishment === 'none') {
    return { store_id: null, entry: { store_id: null } };
  }
  return {
    OR: [
      { store_id: establishment },
      { store_id: null, entry: { store_id: establishment } },
    ],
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

/**
 * Financial reports of the organization panel (F9): trial balance, balance
 * sheet, income statement and general ledger, by establishment and
 * consolidated.
 *
 * Branches by `fiscal_scope` (DT-14):
 *  - ORGANIZATION: one entity. «Todos» = the entity (with its name and NIT);
 *    a store or «Sin establecimiento» = that slice of the entity's lines.
 *  - STORE: one entity per store. A store = that store's entity; «Todos»
 *    without `accounting_entity_id` = «Consolidación (de gestión)» of every
 *    NIT; `accounting_entity_id` narrows to one NIT.
 *
 * Same accounting rules as the store reports (FQ6): posted and voided entries
 * (a void nets with its reversal), balances signed by section or nature
 * (never `Math.abs`, F9-R8), cumulative balance sheet with the result of the
 * year, memorandum accounts (classes 8 and 9) in their own section outside
 * the totals (R3 · DT-61, F9-R9). No internal id is part of a label (F9-R13).
 */
@Injectable()
export class OrgFinancialReportsService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly orgPrisma: OrganizationPrismaService,
    private readonly fiscalScope: FiscalScopeService,
  ) {}

  private requireOrgId(): number {
    const orgId = RequestContextService.getOrganizationId();
    if (!orgId) {
      throw new ForbiddenException('Organization context required');
    }
    return orgId;
  }

  private async resolveScope(
    query: OrgFinancialReportQueryDto,
  ): Promise<ResolvedScope> {
    const organization_id = this.requireOrgId();
    const fiscal_scope = await this.fiscalScope.requireFiscalScope(
      organization_id,
    );

    const fiscal_period = await this.orgPrisma.fiscal_periods.findFirst({
      where: { id: query.fiscal_period_id },
    });
    if (!fiscal_period) {
      throw new VendixHttpException(ErrorCodes.ACC_FIND_003);
    }

    const establishment = query.store_id ?? null;
    let store_name: string | null = null;
    if (typeof establishment === 'number') {
      // Scoped by organization: a store of another organization is not found.
      const store = await this.orgPrisma.stores.findFirst({
        where: { id: establishment },
        select: { id: true, name: true },
      });
      if (!store) {
        throw new VendixHttpException(
          ErrorCodes.ORG_STORE_001,
          'La tienda no pertenece a esta organización.',
        );
      }
      store_name = store.name;
    }

    // Which entity the request reads (null = every entity of the org).
    let entity_id: number | null = null;
    if (query.accounting_entity_id != null) {
      const entity = await this.prisma.withoutScope().accounting_entities.findFirst({
        where: { id: query.accounting_entity_id, organization_id },
        select: { id: true, store_id: true },
      });
      if (!entity) {
        throw new VendixHttpException(
          ErrorCodes.FISCAL_SCOPE_ACCOUNTING_ENTITY_NOT_FOUND,
          'La entidad contable no pertenece a esta organización.',
        );
      }
      if (
        fiscal_period.accounting_entity_id != null &&
        fiscal_period.accounting_entity_id !== entity.id
      ) {
        throw new BadRequestException(
          'El periodo fiscal no pertenece a la entidad contable solicitada.',
        );
      }
      if (
        typeof establishment === 'number' &&
        entity.store_id != null &&
        entity.store_id !== establishment
      ) {
        throw new BadRequestException(
          'La tienda no coincide con la entidad contable solicitada.',
        );
      }
      entity_id = entity.id;
    } else if (fiscal_scope === 'ORGANIZATION') {
      entity_id =
        fiscal_period.accounting_entity_id ??
        (await this.fiscalScope.findFiscalAccountingEntityId({
          organization_id,
          store_id: null,
        }));
    } else if (typeof establishment === 'number') {
      entity_id = await this.fiscalScope.findFiscalAccountingEntityId({
        organization_id,
        store_id: establishment,
      });
    }

    let scope: OrgReportScope;
    if (fiscal_scope === 'ORGANIZATION') {
      scope = establishment == null ? 'entity' : 'establishment';
    } else if (entity_id != null) {
      // Under STORE each store is its own NIT: its books are the entity's.
      scope = establishment === 'none' ? 'establishment' : 'entity';
    } else {
      scope = establishment == null ? 'management_consolidated' : 'establishment';
    }

    const entity_where: Prisma.accounting_entriesWhereInput = {
      status: { in: REPORT_ENTRY_STATUSES },
      ...(entity_id != null && { accounting_entity_id: entity_id }),
    };

    // Same period of the entity: by id when the period is the entity's own;
    // otherwise (another NIT, or every NIT) by its dates.
    const period_where: Prisma.accounting_entriesWhereInput =
      entity_id != null && fiscal_period.accounting_entity_id === entity_id
        ? { fiscal_period_id: fiscal_period.id }
        : entity_id == null && fiscal_period.accounting_entity_id == null
          ? { fiscal_period_id: fiscal_period.id }
          : {
              fiscal_period: {
                start_date: fiscal_period.start_date,
                end_date: fiscal_period.end_date,
              },
            };

    if (query.date_from || query.date_to) {
      const range: Prisma.DateTimeFilter = {};
      if (query.date_from) range.gte = new Date(query.date_from);
      if (query.date_to) range.lte = new Date(query.date_to);
      period_where.entry_date = range;
    }

    let entity_name: string | null = null;
    let entity_tax_id: string | null = null;
    if (entity_id != null) {
      const description =
        await this.fiscalScope.findAccountingEntityDescription(entity_id);
      entity_name = description?.name ?? null;
      entity_tax_id = description?.tax_id ?? null;
    }

    return {
      organization_id,
      fiscal_scope,
      scope,
      fiscal_period: fiscal_period as ResolvedScope['fiscal_period'],
      entity_where,
      period_where,
      line_where: establishmentLineWhere(establishment),
      establishment,
      store_name,
      entity_name,
      entity_tax_id,
    };
  }

  /** F9-R7 / F9-R13: the title says what the report reads, by name. */
  private buildMeta(scope: ResolvedScope, kind: ReportKind): OrgReportMeta {
    const titles = REPORT_TITLES[kind];
    const nit = scope.entity_tax_id ? ` (NIT ${scope.entity_tax_id})` : '';
    const entity = `${scope.entity_name ?? 'la entidad'}${nit}`;

    let scope_label: string;
    let title: string;
    if (scope.establishment === 'none') {
      scope_label = NO_ESTABLISHMENT_LABEL;
      title = `${titles.establishment} — ${NO_ESTABLISHMENT_LABEL}`;
    } else if (scope.scope === 'establishment') {
      scope_label = scope.store_name ?? '';
      title = `${titles.establishment} — ${scope.store_name}`;
    } else if (scope.scope === 'management_consolidated') {
      scope_label = MANAGEMENT_CONSOLIDATED_LABEL;
      title = `${titles.entity} — ${MANAGEMENT_CONSOLIDATED_LABEL}`;
    } else if (scope.fiscal_scope === 'ORGANIZATION') {
      scope_label = `Consolidado de la entidad${nit}`;
      title = `${titles.entity} — ${entity}`;
    } else {
      scope_label = scope.store_name ?? entity;
      title = `${titles.entity} — ${entity}`;
    }

    return {
      scope: scope.scope,
      fiscal_scope: scope.fiscal_scope,
      establishment:
        scope.establishment == null
          ? 'all'
          : scope.establishment === 'none'
            ? 'none'
            : 'store',
      store_name: scope.store_name,
      entity_name: scope.entity_name,
      entity_tax_id: scope.entity_tax_id,
      scope_label,
      title,
    };
  }

  /**
   * Debit and credit per account over the lines of the matching entries and
   * of the selected establishment. Under «Consolidación (de gestión)» every
   * NIT has its own chart, so rows add up by account code.
   */
  private async aggregateByAccount(
    scope: ResolvedScope,
    entry_where: Prisma.accounting_entriesWhereInput,
  ): Promise<AccountBalanceRow[]> {
    const entries = await this.orgPrisma.accounting_entries.findMany({
      where: entry_where,
      select: { id: true },
    });
    if (entries.length === 0) return [];

    const lines = await this.orgPrisma.accounting_entry_lines.groupBy({
      by: ['account_id'],
      where: {
        entry_id: { in: entries.map((e) => e.id) },
        ...scope.line_where,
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
    }> = await this.orgPrisma.chart_of_accounts.findMany({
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

    const rows: AccountBalanceRow[] = lines.map((line) => {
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
    });

    const merged =
      scope.scope === 'management_consolidated' ? this.mergeByCode(rows) : rows;
    return merged.sort((a, b) => a.account_code.localeCompare(b.account_code));
  }

  private mergeByCode(rows: AccountBalanceRow[]): AccountBalanceRow[] {
    const by_code = new Map<string, AccountBalanceRow>();
    for (const row of rows) {
      const existing = by_code.get(row.account_code);
      if (!existing) {
        by_code.set(row.account_code, { ...row });
        continue;
      }
      existing.total_debit = round2(existing.total_debit + row.total_debit);
      existing.total_credit = round2(existing.total_credit + row.total_credit);
      existing.balance = round2(existing.total_debit - existing.total_credit);
    }
    return [...by_code.values()];
  }

  private basis(scope: ResolvedScope, mode: 'period' | 'cumulative') {
    const period = scope.fiscal_period;
    return {
      fiscal_period_name: period.name,
      mode,
      from_date: mode === 'period' ? period.start_date : null,
      cut_off_date: period.end_date,
      included_statuses: [...REPORT_ENTRY_STATUSES],
    };
  }

  /**
   * Trial balance of the period: every class (1-9), memorandum accounts
   * included (R3 · DT-61), with `balance` = debit − credit and
   * `signed_balance` by the account's nature.
   */
  async getTrialBalance(query: OrgFinancialReportQueryDto) {
    const scope = await this.resolveScope(query);
    const rows = await this.aggregateByAccount(scope, {
      ...scope.entity_where,
      ...scope.period_where,
    });

    const accounts = rows.map((row) => ({
      ...row,
      signed_balance: signedByNature(row.nature, row.total_debit, row.total_credit),
    }));
    const total_debit = round2(sum(accounts.map((a) => a.total_debit)));
    const total_credit = round2(sum(accounts.map((a) => a.total_credit)));

    return {
      fiscal_period: scope.fiscal_period,
      basis: this.basis(scope, 'period'),
      accounts,
      totals: {
        total_debit,
        total_credit,
        difference: round2(total_debit - total_credit),
        is_balanced: isZero(total_debit - total_credit),
      },
      meta: this.buildMeta(scope, 'trial_balance'),
    };
  }

  /**
   * Balance sheet at the cut-off of the period: balances accumulate every
   * entry up to the end of the period, the result not yet carried to equity
   * shows as equity lines, and memorandum accounts go in their own section
   * that never touches the totals (F9-R9). A credit balance on an asset is
   * negative (F9-R8).
   */
  async getBalanceSheet(query: OrgFinancialReportQueryDto) {
    const scope = await this.resolveScope(query);
    const period = scope.fiscal_period;
    const year = period.end_date.getUTCFullYear();
    const year_start = new Date(Date.UTC(year, 0, 1));

    const cumulative = await this.aggregateByAccount(scope, {
      ...scope.entity_where,
      fiscal_period: { end_date: { lte: period.end_date } },
    });
    const current_year = cumulative.some((r) => isProfitAndLoss(r.section))
      ? await this.aggregateByAccount(scope, {
          ...scope.entity_where,
          fiscal_period: {
            start_date: { gte: year_start },
            end_date: { lte: period.end_date },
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
    const equity = [
      ...equity_accounts,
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
      fiscal_period: period,
      basis: this.basis(scope, 'cumulative'),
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
      meta: this.buildMeta(scope, 'balance_sheet'),
    };
  }

  /**
   * Income statement of the period: revenue (4) less cost of sales (6) and
   * production costs (7), less operating expenses (5). Each line keeps the
   * sign of its section, so returns reduce revenue (F9-R8).
   */
  async getIncomeStatement(query: OrgFinancialReportQueryDto) {
    const scope = await this.resolveScope(query);
    const rows = await this.aggregateByAccount(scope, {
      ...scope.entity_where,
      ...scope.period_where,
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
      fiscal_period: scope.fiscal_period,
      basis: this.basis(scope, 'period'),
      revenue,
      cost_of_sales,
      production_costs,
      gross_profit,
      operating_expenses,
      expenses: {
        accounts: expense_accounts,
        total: round2(sum(expense_accounts.map((a) => a.signed_balance))),
      },
      net_income,
      meta: this.buildMeta(scope, 'income_statement'),
    };
  }

  /**
   * General ledger of one account: opening balance from earlier periods (and
   * the part of this period before `date_from`), then each line of the
   * establishment with a running balance signed by the account's nature.
   */
  async getGeneralLedger(query: OrgFinancialReportQueryDto) {
    if (!query.account_id) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        'Elige la cuenta del libro mayor.',
      );
    }
    const scope = await this.resolveScope(query);
    const period = scope.fiscal_period;

    const account = await this.orgPrisma.chart_of_accounts.findFirst({
      where: { id: query.account_id },
    });
    if (!account) {
      throw new NotFoundException('La cuenta no pertenece a esta organización.');
    }

    const opening_entries = await this.orgPrisma.accounting_entries.findMany({
      where: {
        ...scope.entity_where,
        OR: [
          { fiscal_period: { end_date: { lt: period.start_date } } },
          ...(query.date_from
            ? [
                {
                  ...scope.period_where,
                  entry_date: { lt: new Date(query.date_from) },
                },
              ]
            : []),
        ],
      },
      select: { id: true },
    });
    let opening_balance = 0;
    if (opening_entries.length > 0) {
      const opening = await this.orgPrisma.accounting_entry_lines.aggregate({
        where: {
          account_id: account.id,
          entry_id: { in: opening_entries.map((e) => e.id) },
          ...scope.line_where,
        },
        _sum: { debit_amount: true, credit_amount: true },
      });
      opening_balance = signedByNature(
        account.nature,
        Number(opening._sum.debit_amount ?? 0),
        Number(opening._sum.credit_amount ?? 0),
      );
    }

    const entries = await this.orgPrisma.accounting_entries.findMany({
      where: { ...scope.entity_where, ...scope.period_where },
      select: { id: true },
    });
    const lines =
      entries.length === 0
        ? []
        : await this.orgPrisma.accounting_entry_lines.findMany({
            where: {
              account_id: account.id,
              entry_id: { in: entries.map((e) => e.id) },
              ...scope.line_where,
            },
            include: {
              store: { select: { id: true, name: true } },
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
    const ledger_lines = lines.map((line: any) => {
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
        // F9-R5: the store of the line, else the header's.
        store: line.store ?? line.entry.store ?? null,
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
      fiscal_period: period,
      basis: this.basis(scope, 'period'),
      account: {
        id: account.id,
        code: account.code,
        name: account.name,
        account_type: account.account_type,
        nature: account.nature,
      },
      opening_balance,
      lines: ledger_lines,
      totals: { total_debit, total_credit, final_balance: running_balance },
      closing_balance: running_balance,
      meta: this.buildMeta(scope, 'general_ledger'),
    };
  }
}
