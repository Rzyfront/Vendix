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
import { RequestContextService } from '../../../common/context/request-context.service';
import { ResponseService } from '../../../common/responses/response.service';
import { sendXlsxReport } from '../../../common/reports/report-response.util';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { OrgAccountingScopeService } from '../accounting/org-accounting-scope.service';
import { ExogenousConfigScopeService } from '../../store/exogenous/config/exogenous-config-scope.service';
import { ExogenousPreviewService } from '../../store/exogenous/engine/exogenous-preview.service';
import { ExogenousPreviewCellQueryDto } from '../../store/exogenous/engine/exogenous-preview.dto';

/**
 * FF2 · TF2.3 (R1 · RF3.1, RF3.2; A3 · DT-85, A5): vista previa de la
 * exógena desde la organización, con `organization:exogenous:preview`. Con
 * `fiscal_scope` STORE, `?store_id=<n>` elige la tienda cuya entidad fiscal
 * se calcula. Solo lectura.
 */
@Controller('organization/exogenous/preview')
@UseGuards(PermissionsGuard)
export class OrgExogenousPreviewController {
  constructor(
    private readonly preview_service: ExogenousPreviewService,
    private readonly scope_service: ExogenousConfigScopeService,
    private readonly org_scope: OrgAccountingScopeService,
    private readonly response_service: ResponseService,
  ) {}

  @Get(':year/:format_code')
  @Permissions('organization:exogenous:preview')
  async preview(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Query('store_id') store_id_raw?: string,
  ) {
    const ctx = await this.context(store_id_raw);
    return this.response_service.success(
      await this.preview_service.preview(ctx, year, format_code),
    );
  }

  @Get(':year/:format_code/cell')
  @Permissions('organization:exogenous:preview')
  async cell(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Query() query: ExogenousPreviewCellQueryDto,
    @Query('store_id') store_id_raw?: string,
  ) {
    const ctx = await this.context(store_id_raw);
    return this.response_service.success(
      await this.preview_service.cellDetail(ctx, year, format_code, {
        concept_code: query.concept_code,
        nit: query.nit,
        column_code: query.column_code,
      }),
    );
  }

  @Get(':year/:format_code/export')
  @Permissions('organization:exogenous:preview')
  async export(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Res() res: Response,
    @Query('store_id') store_id_raw?: string,
  ): Promise<void> {
    const ctx = await this.context(store_id_raw);
    const { buffer, filename } = await this.preview_service.exportXlsx(
      ctx,
      year,
      format_code,
    );
    sendXlsxReport(res, buffer, filename);
  }

  private async context(store_id_raw?: string) {
    const store_id_filter = store_id_raw ? Number(store_id_raw) : undefined;
    const scope = await this.org_scope.resolveEffectiveFiscalScope({
      store_id_filter:
        store_id_filter && Number.isInteger(store_id_filter)
          ? store_id_filter
          : undefined,
    });
    return this.scope_service.requireContext(
      await this.scope_service.resolve({
        caller: 'organization',
        access: 'read',
        organization_id: scope.organization_id,
        store_id: scope.store_id ?? null,
        user_id: RequestContextService.getUserId() ?? null,
      }),
    );
  }
}
