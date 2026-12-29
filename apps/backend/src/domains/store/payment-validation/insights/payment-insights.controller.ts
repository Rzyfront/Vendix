import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { buildReportFilename, sendXlsxReport } from '../../../../common/reports/report-response.util';
import { PaymentInsightsItemsDto, PaymentInsightsQueryDto } from './payment-insights-query.dto';
import { PaymentInsightsService } from './payment-insights.service';

/** QUI-1463 — panel «Plata protegida» del módulo Pagos. Solo lectura. */
@Controller('store/payment-center/insights')
@UseGuards(PermissionsGuard)
export class PaymentInsightsController {
  constructor(
    private readonly insights: PaymentInsightsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('store:payments:view')
  async overview(@Query() query: PaymentInsightsQueryDto) {
    return this.responseService.success(await this.insights.overview(query), 'Resumen de pagos protegidos obtenido');
  }

  @Get('items')
  @Permissions('store:payments:view')
  async items(@Query() query: PaymentInsightsItemsDto) {
    const { data, total, page, limit } = await this.insights.items(query);
    return this.responseService.paginated(data, total, page, limit, 'Pagos obtenidos');
  }

  @Get('export')
  @Permissions('store:payments:view')
  async export(@Query() query: PaymentInsightsQueryDto, @Res() res: Response): Promise<void> {
    const { buffer, tz } = await this.insights.exportWorkbook(query);
    sendXlsxReport(res, buffer, buildReportFilename('plata_protegida', { tz }));
  }
}
