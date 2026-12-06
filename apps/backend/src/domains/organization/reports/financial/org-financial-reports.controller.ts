import { Controller, Get, Query, UseGuards } from '@nestjs/common';

import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { ResponseService } from '../../../../common/responses/response.service';

import { OrgFinancialReportsService } from './org-financial-reports.service';
import { OrgFinancialReportQueryDto } from '../dto/org-financial-report-query.dto';

/**
 * Reportes financieros de la organización (F9): balance de prueba, Balance
 * General, estado de resultados y libro mayor, por establecimiento
 * (`?store_id=X`, o `?store_id=none` para «Sin establecimiento
 * (organización)») y consolidados (sin `store_id`). Ramifican por
 * `fiscal_scope`; la respuesta trae `meta` con el alcance y su rótulo.
 */
@Controller('organization/reports/financial')
@UseGuards(PermissionsGuard)
export class OrgFinancialReportsController {
  constructor(
    private readonly financialReports: OrgFinancialReportsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('trial-balance')
  @Permissions('reports:financial:read')
  async getTrialBalance(@Query() query: OrgFinancialReportQueryDto) {
    const data = await this.financialReports.getTrialBalance(query);
    return this.responseService.success(data, 'Balance de prueba obtenido');
  }

  @Get('balance-sheet')
  @Permissions('reports:financial:read')
  async getBalanceSheet(@Query() query: OrgFinancialReportQueryDto) {
    const data = await this.financialReports.getBalanceSheet(query);
    return this.responseService.success(data, 'Balance general obtenido');
  }

  @Get('income-statement')
  @Permissions('reports:financial:read')
  async getIncomeStatement(@Query() query: OrgFinancialReportQueryDto) {
    const data = await this.financialReports.getIncomeStatement(query);
    return this.responseService.success(
      data,
      'Estado de resultados obtenido',
    );
  }

  @Get('general-ledger')
  @Permissions('reports:financial:read')
  async getGeneralLedger(@Query() query: OrgFinancialReportQueryDto) {
    const data = await this.financialReports.getGeneralLedger(query);
    return this.responseService.success(data, 'Libro mayor obtenido');
  }
}
