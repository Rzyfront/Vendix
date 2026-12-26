import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Type } from 'class-transformer';
import { IsDateString, IsIn, IsInt, IsOptional, Matches, Max, Min } from 'class-validator';
import { ResponseService } from '../../../common/responses/response.service';
import { sendXlsxReport } from '../../../common/reports/report-response.util';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { FISCAL_MODULE_LABELS } from './services/vex-fiscal-audit.labels';
import {
  VEX_FISCAL_LOG_MAX_LIMIT,
  VexFiscalLogService,
} from './services/vex-fiscal-log.service';

/** `YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`, store wall clock. */
const LOCAL_DATE = /^\d{4}-\d{2}-\d{2}(T([01]\d|2[0-3]):[0-5]\d)?$/;
const DATE_MESSAGE = (field: string) =>
  `${field} debe ser una fecha real con formato AAAA-MM-DD, con hora opcional (AAAA-MM-DDTHH:mm)`;

export class VexFiscalLogQueryDto {
  @IsOptional()
  @IsIn(Object.keys(FISCAL_MODULE_LABELS))
  module?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  user_id?: number;

  @IsOptional()
  @Matches(LOCAL_DATE, { message: DATE_MESSAGE('date_from') })
  // `strict` rejects impossible days (2026-02-30) the regex lets through.
  @IsDateString({ strict: true }, { message: DATE_MESSAGE('date_from') })
  date_from?: string;

  @IsOptional()
  @Matches(LOCAL_DATE, { message: DATE_MESSAGE('date_to') })
  // `strict` rejects impossible days (2026-02-30) the regex lets through.
  @IsDateString({ strict: true }, { message: DATE_MESSAGE('date_to') })
  date_to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(VEX_FISCAL_LOG_MAX_LIMIT)
  limit?: number;
}

/**
 * FV0 · TV0.7 (R4 · RV0.6; P1 = A) — «Registro de Vex» outside the chat.
 * Deliberately NOT under `VexController` (`@Roles(OWNER, ADMIN)` + Vex on):
 * the accountant reads and downloads it with the accounting reports
 * permission the owner grants, without using Vex (R2 untouched).
 */
@Controller('store/vex-fiscal-log')
@UseGuards(PermissionsGuard)
export class VexFiscalLogController {
  constructor(
    private readonly log: VexFiscalLogService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('store:accounting:reports:read')
  async list(@Query() query: VexFiscalLogQueryDto) {
    return this.responseService.success(
      await this.log.list(query),
      'Registro de Vex',
    );
  }

  @Get('export')
  @Permissions('store:accounting:reports:read')
  async export(
    @Query() query: VexFiscalLogQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, filename } = await this.log.export(query);
    sendXlsxReport(res, buffer, filename);
  }
}
