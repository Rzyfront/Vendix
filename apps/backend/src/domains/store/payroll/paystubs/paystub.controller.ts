import {
  Controller,
  Get,
  Post,
  Param,
  HttpCode,
  HttpStatus,
  UseGuards,
  Res,
  StreamableFile,
} from '@nestjs/common';
import type { Response } from 'express';
import { PaystubService } from './paystub.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';

@Controller('store/payroll')
@UseGuards(PermissionsGuard)
export class PaystubController {
  constructor(
    private readonly paystub_service: PaystubService,
    private readonly response_service: ResponseService,
  ) {}

  /**
   * Get (or lazily generate) a paystub PDF for a single payroll item.
   */
  @Get('items/:id/payslip')
  @Permissions('payroll:read')
  async getPayslip(@Param('id') id: string) {
    const result = await this.paystub_service.getPaystub(+id);
    return this.response_service.success(result);
  }

  /**
   * Bulk-generate paystub PDFs for all items in a payroll run.
   */
  @Post('runs/:id/generate-payslips')
  @Permissions('payroll:write')
  @HttpCode(HttpStatus.OK)
  async generateBulkPayslips(@Param('id') id: string) {
    const result = await this.paystub_service.generateBulkPaystubs(+id);
    return this.response_service.success(
      result,
      `${result.generated} paystubs generated`,
    );
  }

  /**
   * Get (or lazily generate) a settlement paystub PDF.
   */
  @Get('settlements/:id/payslip')
  @Permissions('payroll:read')
  async getSettlementPayslip(@Param('id') id: string) {
    const result = await this.paystub_service.getSettlementPaystub(+id);
    return this.response_service.success(result);
  }

  /**
   * The paystub as a real PDF (`application/pdf`). The JSON route above stays
   * for consumers that follow the signed URL.
   */
  @Get('items/:id/payslip/pdf')
  @Permissions('payroll:read')
  async downloadPayslipPdf(
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const file = await this.paystub_service.getPaystubPdf(+id);
    return this.pdfResponse(response, file);
  }

  /** The settlement voucher as a real PDF. */
  @Get('settlements/:id/payslip/pdf')
  @Permissions('payroll:read')
  async downloadSettlementPdf(
    @Param('id') id: string,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const file = await this.paystub_service.getSettlementPdf(+id);
    return this.pdfResponse(response, file);
  }

  private pdfResponse(
    response: Response,
    file: { buffer: Buffer; filename: string },
  ): StreamableFile {
    response.setHeader('Content-Type', 'application/pdf');
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="${file.filename}"`,
    );
    response.setHeader('Content-Length', String(file.buffer.length));
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'private, no-store');
    return new StreamableFile(file.buffer);
  }
}
