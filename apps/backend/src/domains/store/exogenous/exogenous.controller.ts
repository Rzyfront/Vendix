import {
  Controller,
  Get,
  Post,
  Body,
  Param,
  ParseIntPipe,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { sendXlsxReport } from '@common/reports/report-response.util';
import { ExogenousService } from './exogenous.service';
import { ResponseService } from '@common/responses/response.service';
import { GenerateReportDto, QueryReportsDto } from './dto';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';

@Controller('store/exogenous')
// FQ1 · TQ1.3 (I-11): sin la guarda los `@Permissions` no se evaluaban.
@UseGuards(PermissionsGuard)
export class ExogenousController {
  constructor(
    private readonly exogenous_service: ExogenousService,
    private readonly response_service: ResponseService,
  ) {}

  @Get('reports')
  @Permissions('exogenous:read')
  async findAll(@Query() query: QueryReportsDto) {
    const result = await this.exogenous_service.findAll(query);
    return this.response_service.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  @Post('reports/generate')
  @Permissions('exogenous:write')
  async generateReport(@Body() dto: GenerateReportDto) {
    const result = await this.exogenous_service.generateReport(dto);
    return this.response_service.success(
      result,
      'Report generated successfully',
    );
  }

  @Get('reports/:id')
  @Permissions('exogenous:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    const result = await this.exogenous_service.findOne(id);
    return this.response_service.success(result);
  }

  @Get('reports/:id/lines')
  @Permissions('exogenous:read')
  async getReportLines(
    @Param('id', ParseIntPipe) id: number,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    const result = await this.exogenous_service.getReportLines(
      id,
      +(page || 1),
      +(limit || 50),
    );
    return this.response_service.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  @Get('reports/:id/download')
  @Permissions('exogenous:read')
  async downloadReport(
    @Param('id', ParseIntPipe) id: number,
    @Query('format') format?: string,
  ) {
    const result = await this.exogenous_service.downloadReport(
      id,
      format || 'txt',
    );
    return this.response_service.success(result, 'Download URL generated');
  }

  @Post('reports/:id/submit')
  @Permissions('exogenous:write')
  async markAsSubmitted(@Param('id', ParseIntPipe) id: number) {
    const result = await this.exogenous_service.markAsSubmitted(id);
    return this.response_service.success(result, 'Report marked as submitted');
  }

  @Get('auxiliary/:year/download')
  @Permissions('exogenous:read')
  async downloadAuxiliary(
    @Param('year', ParseIntPipe) year: number,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, filename } =
      await this.exogenous_service.downloadAuxiliary(year);
    sendXlsxReport(res, buffer, filename);
  }

  @Get('validate/:year')
  @Permissions('exogenous:read')
  async validateYear(@Param('year') year: string) {
    const result = await this.exogenous_service.validateYear(+year);
    return this.response_service.success(result);
  }

  @Get('stats/:year')
  @Permissions('exogenous:read')
  async getStats(@Param('year') year: string) {
    const result = await this.exogenous_service.getStats(+year);
    return this.response_service.success(result);
  }
}
