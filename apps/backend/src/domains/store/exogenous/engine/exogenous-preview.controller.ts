import {
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { sendXlsxReport } from '@common/reports/report-response.util';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { ExogenousConfigScopeService } from '../config/exogenous-config-scope.service';
import { ExogenousPreviewService } from './exogenous-preview.service';
import { ExogenousPreviewCellQueryDto } from './exogenous-preview.dto';

/**
 * FF2 · TF2.3 (R1 · RF3.1, RF3.2; A3 · DT-85): vista previa de la exógena
 * desde la tienda. Solo lectura con `store:exogenous:preview`; la entidad
 * fiscal la decide `fiscal_scope` (la de la tienda con STORE, la de la
 * organización con ORGANIZATION).
 */
@Controller('store/exogenous/preview')
@UseGuards(PermissionsGuard)
export class ExogenousPreviewController {
  constructor(
    private readonly preview_service: ExogenousPreviewService,
    private readonly scope_service: ExogenousConfigScopeService,
    private readonly response_service: ResponseService,
  ) {}

  @Get(':year/:format_code')
  @Permissions('store:exogenous:preview')
  async preview(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
  ) {
    const ctx = await this.context();
    return this.response_service.success(
      await this.preview_service.preview(ctx, year, format_code),
    );
  }

  @Get(':year/:format_code/cell')
  @Permissions('store:exogenous:preview')
  async cell(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Query() query: ExogenousPreviewCellQueryDto,
  ) {
    const ctx = await this.context();
    return this.response_service.success(
      await this.preview_service.cellDetail(ctx, year, format_code, {
        concept_code: query.concept_code,
        nit: query.nit,
        column_code: query.column_code,
      }),
    );
  }

  @Get(':year/:format_code/export')
  @Permissions('store:exogenous:preview')
  async export(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Res() res: Response,
  ): Promise<void> {
    const ctx = await this.context();
    const { buffer, filename } = await this.preview_service.exportXlsx(
      ctx,
      year,
      format_code,
    );
    sendXlsxReport(res, buffer, filename);
  }

  private async context() {
    const organization_id = RequestContextService.getOrganizationId();
    const store_id = RequestContextService.getStoreId();
    if (!organization_id || !store_id) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
    return this.scope_service.requireContext(
      await this.scope_service.resolve({
        caller: 'store',
        access: 'read',
        organization_id,
        store_id,
        user_id: RequestContextService.getUserId() ?? null,
      }),
    );
  }
}
