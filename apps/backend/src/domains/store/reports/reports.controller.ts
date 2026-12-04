import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { ResponseService } from '../../../common/responses/response.service';
import { PayrollReportsService } from './payroll/payroll-reports.service';
import { PayrollReportsExportService } from './payroll/payroll-reports-export.service';
import { PayrollReportKind } from '../../../common/reports/payroll-report.shared';
import {
  sendPdfReport,
  sendXlsxReport,
} from '../../../common/reports/report-response.util';
import { ReportQueryDto } from './dto/report-query.dto';

@Controller('store/reports')
@UseGuards(PermissionsGuard)
export class ReportsController {
  constructor(
    private readonly payroll_reports_service: PayrollReportsService,
    private readonly payroll_reports_export: PayrollReportsExportService,
    private readonly response_service: ResponseService,
  ) {}

  // ==================== PAYROLL REPORTS ====================

  @Get('payroll/summary')
  @Permissions('store:payroll:read')
  async getPayrollSummary(@Query() query: ReportQueryDto) {
    const result = await this.payroll_reports_service.getPayrollSummary(
      query.date_from,
      query.date_to,
    );
    return this.response_service.success(result);
  }

  @Get('payroll/by-employee')
  @Permissions('store:payroll:read')
  async getPayrollByEmployee(@Query() query: ReportQueryDto) {
    const result = await this.payroll_reports_service.getPayrollByEmployee(
      query.date_from,
      query.date_to,
    );
    return this.response_service.success(result);
  }

  @Get('payroll/provisions')
  @Permissions('store:payroll:read')
  async getPayrollProvisions(@Query() query: ReportQueryDto) {
    const result = await this.payroll_reports_service.getPayrollProvisions(
      query.date_from,
      query.date_to,
    );
    return this.response_service.success(result);
  }

  // ---- Exportación (mismas filas y totales que la pantalla) ----

  private async sendPayrollExport(
    kind: PayrollReportKind,
    format: 'xlsx' | 'pdf',
    query: ReportQueryDto,
    res: Response,
  ): Promise<void> {
    const file = await this.payroll_reports_export.export(kind, format, query);
    if (format === 'pdf') sendPdfReport(res, file.buffer, file.filename);
    else sendXlsxReport(res, file.buffer, file.filename);
  }

  @Get('payroll/summary/export')
  @Permissions('store:payroll:read')
  exportPayrollSummary(@Query() query: ReportQueryDto, @Res() res: Response) {
    return this.sendPayrollExport('summary', 'xlsx', query, res);
  }

  @Get('payroll/summary/export-pdf')
  @Permissions('store:payroll:read')
  exportPayrollSummaryPdf(@Query() query: ReportQueryDto, @Res() res: Response) {
    return this.sendPayrollExport('summary', 'pdf', query, res);
  }

  @Get('payroll/by-employee/export')
  @Permissions('store:payroll:read')
  exportPayrollByEmployee(@Query() query: ReportQueryDto, @Res() res: Response) {
    return this.sendPayrollExport('by-employee', 'xlsx', query, res);
  }

  @Get('payroll/by-employee/export-pdf')
  @Permissions('store:payroll:read')
  exportPayrollByEmployeePdf(@Query() query: ReportQueryDto, @Res() res: Response) {
    return this.sendPayrollExport('by-employee', 'pdf', query, res);
  }

  @Get('payroll/provisions/export')
  @Permissions('store:payroll:read')
  exportPayrollProvisions(@Query() query: ReportQueryDto, @Res() res: Response) {
    return this.sendPayrollExport('provisions', 'xlsx', query, res);
  }

  @Get('payroll/provisions/export-pdf')
  @Permissions('store:payroll:read')
  exportPayrollProvisionsPdf(@Query() query: ReportQueryDto, @Res() res: Response) {
    return this.sendPayrollExport('provisions', 'pdf', query, res);
  }
}
