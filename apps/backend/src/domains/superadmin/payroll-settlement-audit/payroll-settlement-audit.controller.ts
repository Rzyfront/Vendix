import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { Roles } from '../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { UserRole } from '../../auth/enums/user-role.enum';
import { ResponseService } from '../../../common/responses/response.service';
import {
  sendPdfReport,
  sendXlsxReport,
} from '../../../common/reports/report-response.util';
import { PayrollSettlementAuditService } from './payroll-settlement-audit.service';
import { SettlementDifferencesQueryDto } from './dto/settlement-differences-query.dto';

/**
 * QUI-1126 · Read-only differences report of final settlements. Super admin
 * only (Vendix team with its accountant): not exposed to the companies yet.
 */
@Controller('superadmin/payroll/settlement-differences')
@UseGuards(RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class PayrollSettlementAuditController {
  constructor(
    private readonly audit_service: PayrollSettlementAuditService,
    private readonly response_service: ResponseService,
  ) {}

  @Get()
  async getDifferences(@Query() query: SettlementDifferencesQueryDto) {
    const report = await this.audit_service.getDifferences(query);
    return this.response_service.success(report);
  }

  @Get('export')
  async exportXlsx(
    @Query() query: SettlementDifferencesQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.audit_service.exportDifferences(query, 'xlsx');
    sendXlsxReport(res, file.buffer, file.filename);
  }

  @Get('export-pdf')
  async exportPdf(
    @Query() query: SettlementDifferencesQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.audit_service.exportDifferences(query, 'pdf');
    sendPdfReport(res, file.buffer, file.filename);
  }
}
