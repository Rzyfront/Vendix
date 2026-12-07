import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { RequestContextService } from '../../../common/context/request-context.service';
import { ResponseService } from '../../../common/responses/response.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { OrgAccountingScopeService } from '../accounting/org-accounting-scope.service';
import { ExogenousConfigService } from '../../store/exogenous/config/exogenous-config.service';
import {
  ExogenousConfigAccess,
  ExogenousConfigScopeService,
} from '../../store/exogenous/config/exogenous-config-scope.service';
import {
  UpdateConceptRulesDto,
  UpdateMinorAmountBasisDto,
} from '../../store/exogenous/config/exogenous-config.dto';

/**
 * FF1 · TF1.3 (R2 · DT-49, A1, A3 · DT-85, A5): configuración de formatos de
 * la exógena por año desde la organización. Con `fiscal_scope` STORE,
 * `?store_id=<n>` elige la tienda cuya entidad fiscal se configura (si la
 * organización tiene una sola tienda activa se elige sola).
 */
@Controller('organization/exogenous/config')
@UseGuards(PermissionsGuard)
export class OrgExogenousConfigController {
  constructor(
    private readonly config_service: ExogenousConfigService,
    private readonly scope_service: ExogenousConfigScopeService,
    private readonly org_scope: OrgAccountingScopeService,
    private readonly response_service: ResponseService,
  ) {}

  @Get('templates/:year')
  @Permissions('organization:exogenous:config:read')
  async listTemplates(@Param('year', ParseIntPipe) year: number) {
    return this.response_service.success(
      await this.config_service.listTemplates(year),
    );
  }

  @Get(':year')
  @Permissions('organization:exogenous:config:read')
  async listConfigs(
    @Param('year', ParseIntPipe) year: number,
    @Query('store_id') store_id_raw?: string,
  ) {
    const ctx = await this.context('read', store_id_raw);
    return this.response_service.success(
      ctx ? await this.config_service.listConfigs(ctx, year) : [],
    );
  }

  @Get(':year/:format_code')
  @Permissions('organization:exogenous:config:read')
  async getConfig(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Query('store_id') store_id_raw?: string,
  ) {
    const ctx = this.scope_service.requireContext(
      await this.context('read', store_id_raw),
    );
    return this.response_service.success(
      await this.config_service.getConfig(ctx, year, format_code),
    );
  }

  @Post(':year/:format_code')
  @Permissions('organization:exogenous:config:write')
  async createFromTemplate(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Query('store_id') store_id_raw?: string,
  ) {
    const ctx = (await this.context('write', store_id_raw))!;
    return this.response_service.created(
      await this.config_service.createFromTemplate(ctx, year, format_code),
      'Configuración creada desde la plantilla de Vendix',
    );
  }

  @Put(':year/:format_code/concepts/:concept_code')
  @Permissions('organization:exogenous:config:write')
  async updateConcept(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Param('concept_code') concept_code: string,
    @Body() dto: UpdateConceptRulesDto,
    @Query('store_id') store_id_raw?: string,
  ) {
    const ctx = (await this.context('write', store_id_raw))!;
    return this.response_service.updated(
      await this.config_service.updateConcept(
        ctx,
        year,
        format_code,
        concept_code,
        dto,
      ),
      'Concepto actualizado',
    );
  }

  @Put(':year/:format_code/minor-amount-basis')
  @Permissions('organization:exogenous:config:write')
  async updateMinorAmountBasis(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Body() dto: UpdateMinorAmountBasisDto,
    @Query('store_id') store_id_raw?: string,
  ) {
    const ctx = (await this.context('write', store_id_raw))!;
    return this.response_service.updated(
      await this.config_service.updateMinorAmountBasis(ctx, year, format_code, dto),
      'Tope de cuantías menores actualizado',
    );
  }

  @Get(':year/:format_code/history')
  @Permissions('organization:exogenous:config:read')
  async getHistory(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Query('store_id') store_id_raw?: string,
  ) {
    const ctx = this.scope_service.requireContext(
      await this.context('read', store_id_raw),
    );
    return this.response_service.success(
      await this.config_service.getHistory(ctx, year, format_code),
    );
  }

  /** FF3 (QUI-1110): copia la configuración de otro año a este. */
  @Post(':year/copy-from/:source_year')
  @Permissions('organization:exogenous:config:write')
  async copyFromYear(
    @Param('year', ParseIntPipe) year: number,
    @Param('source_year', ParseIntPipe) source_year: number,
    @Query('store_id') store_id_raw?: string,
  ) {
    const ctx = (await this.context('write', store_id_raw))!;
    return this.response_service.success(
      await this.config_service.copyFromYear(ctx, year, source_year),
      'Configuración copiada',
    );
  }

  /** FF3 (QUI-1110): restaura el formato a la plantilla de Vendix. */
  @Post(':year/:format_code/restore')
  @Permissions('organization:exogenous:config:write')
  async restoreFormat(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Query('store_id') store_id_raw?: string,
  ) {
    const ctx = (await this.context('write', store_id_raw))!;
    return this.response_service.updated(
      await this.config_service.restoreFormat(ctx, year, format_code),
      'Formato restaurado a los valores por defecto',
    );
  }

  /** FF3 (QUI-1110): restaura un concepto a las reglas sugeridas. */
  @Post(':year/:format_code/concepts/:concept_code/restore')
  @Permissions('organization:exogenous:config:write')
  async restoreConcept(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Param('concept_code') concept_code: string,
    @Query('store_id') store_id_raw?: string,
  ) {
    const ctx = (await this.context('write', store_id_raw))!;
    return this.response_service.updated(
      await this.config_service.restoreConcept(ctx, year, format_code, concept_code),
      'Concepto restaurado a los valores por defecto',
    );
  }

  private async context(access: ExogenousConfigAccess, store_id_raw?: string) {
    const store_id_filter = store_id_raw ? Number(store_id_raw) : undefined;
    const scope = await this.org_scope.resolveEffectiveFiscalScope({
      store_id_filter:
        store_id_filter && Number.isInteger(store_id_filter)
          ? store_id_filter
          : undefined,
    });
    return this.scope_service.resolve({
      caller: 'organization',
      access,
      organization_id: scope.organization_id,
      store_id: scope.store_id ?? null,
      user_id: RequestContextService.getUserId() ?? null,
    });
  }
}
