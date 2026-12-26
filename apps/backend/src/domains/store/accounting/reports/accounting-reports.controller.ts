import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { UseGuards } from '@nestjs/common';
import { Controller, Get, Query, Res } from '@nestjs/common';
import type { Response } from 'express';
import { emitReportExport } from '../../../../common/reports/report-export';
import type {
  ReportColumn,
  ReportSheet,
} from '../../../../common/reports/report-column.types';
import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
} from '../../../../common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  ReportFilterLabelsService,
  type ReportFilterKey,
} from '../../analytics/services/report-filter-labels.service';
import { AccountingReportsService } from './accounting-reports.service';
import { InventoryReconciliationService } from './inventory-reconciliation.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { ReportQueryDto } from './dto/report-query.dto';
import { UnpostedDocumentsQueryDto } from './dto/unposted-documents-query.dto';
import {
  AuxiliaryLedgerQueryDto,
  SubsidiaryLedgerQueryDto,
} from './dto/subsidiary-ledger-query.dto';
import { InventoryReconciliationQueryDto } from './dto/inventory-reconciliation-query.dto';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';

interface AccountRow {
  account_code: string;
  account_name: string;
  signed_balance?: number;
  balance?: number;
}

const ACCOUNT_COLUMNS: ReportColumn[] = [
  { key: 'account_code', header: 'Código', type: 'text' },
  { key: 'account_name', header: 'Cuenta', type: 'text' },
  { key: 'balance', header: 'Monto', type: 'currency' },
];

const amountOf = (row: AccountRow) =>
  Number(row.signed_balance ?? row.balance ?? 0);

/** Accounts of one section followed by its total, as the screen lists them. */
function sectionRows(
  title: string,
  section: { accounts: AccountRow[]; total: number },
) {
  return [
    ...section.accounts.map((a) => ({
      account_code: a.account_code || '',
      account_name: a.account_name || '',
      balance: amountOf(a),
    })),
    { account_code: '', account_name: `Total ${title}`, balance: section.total },
  ];
}

/** True when some account of the report moved: totals alone are not data. */
function hasAccounts(...sections: { accounts: AccountRow[] }[]): boolean {
  return sections.some((s) => s.accounts.some((a) => amountOf(a) !== 0));
}

@Controller('store/accounting/reports')
@UseGuards(PermissionsGuard)
export class AccountingReportsController {
  constructor(
    private readonly accounting_reports_service: AccountingReportsService,
    private readonly inventory_reconciliation_service: InventoryReconciliationService,
    private readonly response_service: ResponseService,
    private readonly prisma: StorePrismaService,
    private readonly report_filter_labels_service: ReportFilterLabelsService,
  ) {}

  private async emitAccountingReport(
    res: Response,
    base: string,
    title: string,
    query: object & { date_from?: string; date_to?: string },
    keys: ReportFilterKey[],
    build: (tz: string) => ReportSheet[],
    notice?: string,
  ): Promise<void> {
    const store_id = RequestContextService.getStoreId();
    const tz = store_id
      ? await resolveStoreTimezone(this.prisma, store_id)
      : DEFAULT_STORE_TIMEZONE;
    const filters = await this.report_filter_labels_service.describe(
      query,
      keys,
      tz,
    );
    if (notice) filters.push({ label: 'Aviso', value: notice });
    // Accounting works with whole days; a report asked only by fiscal period
    // has no range of its own.
    const range = query.date_from || query.date_to ? query : undefined;
    await emitReportExport(res, base, build(tz), {
      title,
      tz,
      range,
      dayOnly: true,
      filters,
    });
  }

  @Get('trial-balance/export')
  @Permissions('store:accounting:reports:read')
  async exportTrialBalance(
    @Query() query_dto: ReportQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const result =
      await this.accounting_reports_service.getTrialBalance(query_dto);
    await this.emitAccountingReport(
      res,
      'trial_balance',
      'Balance de Prueba',
      query_dto,
      ['fiscal_period_id', 'account_id'],
      (tz) => [
        {
          name: 'Balance de Prueba',
          columns: [
            { key: 'account_code', header: 'Código', type: 'text' },
            { key: 'account_name', header: 'Cuenta', type: 'text' },
            { key: 'total_debit', header: 'Débito', type: 'currency' },
            { key: 'total_credit', header: 'Crédito', type: 'currency' },
            { key: 'balance', header: 'Saldo', type: 'currency' },
          ],
          rows: result.accounts.map((a: AccountRow) => ({
            ...a,
            balance: amountOf(a),
          })),
          totals: {
            account_name: 'Total',
            total_debit: result.totals.total_debit,
            total_credit: result.totals.total_credit,
          },
          tz,
        },
      ],
    );
  }

  @Get('balance-sheet/export')
  @Permissions('store:accounting:reports:read')
  async exportBalanceSheet(
    @Query() query_dto: ReportQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const result =
      await this.accounting_reports_service.getBalanceSheet(query_dto);
    const rows = hasAccounts(result.assets, result.liabilities, result.equity)
      ? [
          ...sectionRows('Activos', result.assets),
          ...sectionRows('Pasivos', result.liabilities),
          ...sectionRows('Patrimonio', result.equity),
        ]
      : [];
    await this.emitAccountingReport(
      res,
      'balance_sheet',
      'Balance General',
      query_dto,
      ['fiscal_period_id', 'account_id'],
      (tz) => [{ name: 'Balance General', columns: ACCOUNT_COLUMNS, rows, tz }],
    );
  }

  @Get('income-statement/export')
  @Permissions('store:accounting:reports:read')
  async exportIncomeStatement(
    @Query() query_dto: ReportQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const result =
      await this.accounting_reports_service.getIncomeStatement(query_dto);
    const summary = (account_name: string, balance: number) => ({
      account_code: '',
      account_name,
      balance,
    });
    const rows = hasAccounts(result.revenue, result.expenses)
      ? [
          ...sectionRows('Ingresos', result.revenue),
          ...sectionRows('Costo de ventas', result.cost_of_sales),
          ...sectionRows('Costos de producción', result.production_costs),
          summary('Utilidad bruta', result.gross_profit),
          ...sectionRows('Gastos operativos', result.operating_expenses),
          summary('Utilidad neta', result.net_income),
        ]
      : [];
    await this.emitAccountingReport(
      res,
      'income_statement',
      'Estado de Resultados',
      query_dto,
      ['fiscal_period_id', 'account_id'],
      (tz) => [
        { name: 'Estado de Resultados', columns: ACCOUNT_COLUMNS, rows, tz },
      ],
    );
  }

  @Get('general-ledger/export')
  @Permissions('store:accounting:reports:read')
  async exportGeneralLedger(
    @Query() query_dto: ReportQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const result =
      await this.accounting_reports_service.getGeneralLedger(query_dto);
    const rows: Record<string, unknown>[] = result.lines.map((l) => ({ ...l }));
    if (result.opening_balance !== 0) {
      rows.unshift({
        entry_description: 'Saldo inicial',
        running_balance: result.opening_balance,
      });
    }
    await this.emitAccountingReport(
      res,
      'general_ledger',
      'Libro Mayor',
      query_dto,
      ['fiscal_period_id', 'account_id'],
      (tz) => [
        {
          name: 'Libro Mayor',
          columns: [
            { key: 'entry_date', header: 'Fecha', type: 'date-only' },
            { key: 'entry_number', header: 'No. Asiento', type: 'text' },
            { key: 'entry_description', header: 'Descripción', type: 'text' },
            { key: 'debit_amount', header: 'Débito', type: 'currency' },
            { key: 'credit_amount', header: 'Crédito', type: 'currency' },
            { key: 'running_balance', header: 'Saldo', type: 'currency' },
          ],
          rows,
          totals: {
            entry_description: 'Total',
            debit_amount: result.totals.total_debit,
            credit_amount: result.totals.total_credit,
            running_balance: result.totals.final_balance,
          },
          tz,
        },
      ],
    );
  }

  @Get('auxiliary-ledger/export')
  @Permissions('store:accounting:reports:read')
  async exportAuxiliaryLedger(
    @Query() query_dto: AuxiliaryLedgerQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const result =
      await this.accounting_reports_service.getAuxiliaryLedger(query_dto);
    const rows: Record<string, unknown>[] = result.accounts.flatMap(
      (account) => {
        const head = {
          account_code: account.account_code,
          account_name: account.account_name,
        };
        return [
          {
            ...head,
            line_description: 'Saldo inicial',
            running_balance: account.opening_balance,
          },
          ...account.lines.map((line) => ({
            ...line,
            ...head,
            source: line.source?.display ?? '',
          })),
        ];
      },
    );
    await this.emitAccountingReport(
      res,
      'subsidiary_ledger',
      'Libro Auxiliar',
      query_dto,
      ['account_code', 'third_party', 'cost_center'],
      (tz) => [
        {
          name: 'Libro Auxiliar',
          columns: [
            { key: 'account_code', header: 'Código', type: 'text' },
            { key: 'account_name', header: 'Cuenta', type: 'text' },
            { key: 'entry_date', header: 'Fecha', type: 'date-only' },
            { key: 'entry_number', header: 'No. Asiento', type: 'text' },
            { key: 'source', header: 'Documento origen', type: 'text' },
            { key: 'third_party_display', header: 'Tercero', type: 'text' },
            { key: 'store_name', header: 'Tienda', type: 'text' },
            { key: 'cost_center_name', header: 'Centro de costo', type: 'text' },
            { key: 'line_description', header: 'Descripción', type: 'text' },
            { key: 'debit_amount', header: 'Débito', type: 'currency' },
            { key: 'credit_amount', header: 'Crédito', type: 'currency' },
            { key: 'running_balance', header: 'Saldo', type: 'currency' },
          ],
          rows,
          totals: {
            line_description: 'Total',
            debit_amount: result.totals.total_debit,
            credit_amount: result.totals.total_credit,
          },
          tz,
        },
      ],
      result.lines_truncated
        ? `Libro truncado a ${result.line_limit} movimientos. Acota las fechas o la cuenta.`
        : undefined,
    );
  }

  @Get('trial-balance')
  @Permissions('store:accounting:reports:read')
  async getTrialBalance(@Query() query_dto: ReportQueryDto) {
    const result =
      await this.accounting_reports_service.getTrialBalance(query_dto);
    return this.response_service.success(result);
  }

  @Get('balance-sheet')
  @Permissions('store:accounting:reports:read')
  async getBalanceSheet(@Query() query_dto: ReportQueryDto) {
    const result =
      await this.accounting_reports_service.getBalanceSheet(query_dto);
    return this.response_service.success(result);
  }

  @Get('income-statement')
  @Permissions('store:accounting:reports:read')
  async getIncomeStatement(@Query() query_dto: ReportQueryDto) {
    const result =
      await this.accounting_reports_service.getIncomeStatement(query_dto);
    return this.response_service.success(result);
  }

  @Get('general-ledger')
  @Permissions('store:accounting:reports:read')
  async getGeneralLedger(@Query() query_dto: ReportQueryDto) {
    const result =
      await this.accounting_reports_service.getGeneralLedger(query_dto);
    return this.response_service.success(result);
  }

  @Get('unposted-documents')
  @Permissions('store:accounting:reports:read')
  async getUnpostedDocuments(@Query() query_dto: UnpostedDocumentsQueryDto) {
    const result =
      await this.accounting_reports_service.getUnpostedDocuments(query_dto);
    return this.response_service.success(result);
  }

  /**
   * Libro auxiliar (art. 48-55 C.Co, obligatorio para comerciantes). Un solo
   * endpoint con dos modos mutuamente excluyentes, despachados aquí según los
   * query params presentes:
   *   - ?account_code=1435                        → jerárquico padre+hijas
   *   - ?third_party_type=customer&third_party_id=N → por tercero
   */
  @Get('subsidiary-ledger')
  @Permissions('store:accounting:reports:read')
  async getSubsidiaryLedger(@Query() query_dto: SubsidiaryLedgerQueryDto) {
    const has_account_mode = !!query_dto.account_code;
    const has_third_party_mode =
      !!query_dto.third_party_type && query_dto.third_party_id != null;

    if (has_account_mode && has_third_party_mode) {
      throw new VendixHttpException(
        ErrorCodes.ACC_VALIDATE_001,
        'Provide either account_code OR third_party_type+third_party_id, not both',
      );
    }

    if (has_account_mode) {
      const result =
        await this.accounting_reports_service.getSubsidiaryLedgerByAccountRange(
          {
            account_code: query_dto.account_code!,
            date_from: query_dto.date_from,
            date_to: query_dto.date_to,
          },
        );
      return this.response_service.success(result);
    }

    if (has_third_party_mode) {
      const result =
        await this.accounting_reports_service.getSubsidiaryLedgerByThirdParty({
          third_party_type: query_dto.third_party_type!,
          third_party_id: query_dto.third_party_id!,
          date_from: query_dto.date_from,
          date_to: query_dto.date_to,
        });
      return this.response_service.success(result);
    }

    throw new VendixHttpException(
      ErrorCodes.ACC_VALIDATE_001,
      'Provide account_code OR both third_party_type and third_party_id',
    );
  }

  /**
   * FT2 · RT4.1: libro auxiliar combinable por cuenta (con subcuentas) y por
   * tercero (NIT o nombre), con saldo inicial, movimientos con su documento
   * origen y saldo final. El endpoint `subsidiary-ledger` queda igual.
   */
  @Get('auxiliary-ledger')
  @Permissions('store:accounting:reports:read')
  async getAuxiliaryLedger(@Query() query_dto: AuxiliaryLedgerQueryDto) {
    const result =
      await this.accounting_reports_service.getAuxiliaryLedger(query_dto);
    return this.response_service.success(result);
  }

  /**
   * Conciliación auxiliar-vs-mayor de inventario (C5, Ola 3). Papel de
   * trabajo de auditoría READ-ONLY: compara el último snapshot de
   * `inventory_valuation_snapshots` por (location, product, variant) con
   * `snapshot_at <= period_end` contra el saldo de la cuenta 1435 y sus
   * descendientes (asientos `posted`, `entry_date <= period_end`), agrupado
   * por `accounting_entity_id`. No persiste nada.
   */
  @Get('inventory-reconciliation')
  @Permissions('store:accounting:reports:read')
  async getInventoryReconciliation(
    @Query() query_dto: InventoryReconciliationQueryDto,
  ) {
    const result =
      await this.inventory_reconciliation_service.getInventoryReconciliation(
        query_dto,
      );
    return this.response_service.success(result);
  }
}
