import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { ExogenousConfigService } from './exogenous-config.service';
import {
  ExogenousConfigAccess,
  ExogenousConfigScopeService,
} from './exogenous-config-scope.service';
import {
  UpdateConceptRulesDto,
  UpdateMinorAmountBasisDto,
} from './exogenous-config.dto';

/**
 * FF1 · TF1.3 (R2 · DT-49, A3 · DT-85, A5): configuración de formatos de la
 * exógena por año desde la tienda. Editar exige `store:exogenous:config:write`
 * y `fiscal_scope` STORE; bajo ORGANIZATION la tienda solo consulta.
 */
@Controller('store/exogenous/config')
@UseGuards(PermissionsGuard)
export class ExogenousConfigController {
  constructor(
    private readonly config_service: ExogenousConfigService,
    private readonly scope_service: ExogenousConfigScopeService,
    private readonly response_service: ResponseService,
  ) {}

  @Get('templates/:year')
  @Permissions('store:exogenous:config:read')
  async listTemplates(@Param('year', ParseIntPipe) year: number) {
    return this.response_service.success(
      await this.config_service.listTemplates(year),
    );
  }

  @Get(':year')
  @Permissions('store:exogenous:config:read')
  async listConfigs(@Param('year', ParseIntPipe) year: number) {
    const ctx = await this.context('read');
    return this.response_service.success(
      ctx ? await this.config_service.listConfigs(ctx, year) : [],
    );
  }

  @Get(':year/:format_code')
  @Permissions('store:exogenous:config:read')
  async getConfig(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
  ) {
    const ctx = this.scope_service.requireContext(await this.context('read'));
    return this.response_service.success(
      await this.config_service.getConfig(ctx, year, format_code),
    );
  }

  @Post(':year/:format_code')
  @Permissions('store:exogenous:config:write')
  async createFromTemplate(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
  ) {
    const ctx = (await this.context('write'))!;
    return this.response_service.created(
      await this.config_service.createFromTemplate(ctx, year, format_code),
      'Configuración creada desde la plantilla de Vendix',
    );
  }

  @Put(':year/:format_code/concepts/:concept_code')
  @Permissions('store:exogenous:config:write')
  async updateConcept(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Param('concept_code') concept_code: string,
    @Body() dto: UpdateConceptRulesDto,
  ) {
    const ctx = (await this.context('write'))!;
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
  @Permissions('store:exogenous:config:write')
  async updateMinorAmountBasis(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Body() dto: UpdateMinorAmountBasisDto,
  ) {
    const ctx = (await this.context('write'))!;
    return this.response_service.updated(
      await this.config_service.updateMinorAmountBasis(ctx, year, format_code, dto),
      'Tope de cuantías menores actualizado',
    );
  }

  @Get(':year/:format_code/history')
  @Permissions('store:exogenous:config:read')
  async getHistory(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
  ) {
    const ctx = this.scope_service.requireContext(await this.context('read'));
    return this.response_service.success(
      await this.config_service.getHistory(ctx, year, format_code),
    );
  }

  /** FF3 (QUI-1110): copia la configuración de otro año a este. */
  @Post(':year/copy-from/:source_year')
  @Permissions('store:exogenous:config:write')
  async copyFromYear(
    @Param('year', ParseIntPipe) year: number,
    @Param('source_year', ParseIntPipe) source_year: number,
  ) {
    const ctx = (await this.context('write'))!;
    return this.response_service.success(
      await this.config_service.copyFromYear(ctx, year, source_year),
      'Configuración copiada',
    );
  }

  /** FF3 (QUI-1110): restaura el formato a la plantilla de Vendix. */
  @Post(':year/:format_code/restore')
  @Permissions('store:exogenous:config:write')
  async restoreFormat(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
  ) {
    const ctx = (await this.context('write'))!;
    return this.response_service.updated(
      await this.config_service.restoreFormat(ctx, year, format_code),
      'Formato restaurado a los valores por defecto',
    );
  }

  /** FF3 (QUI-1110): restaura un concepto a las reglas sugeridas. */
  @Post(':year/:format_code/concepts/:concept_code/restore')
  @Permissions('store:exogenous:config:write')
  async restoreConcept(
    @Param('year', ParseIntPipe) year: number,
    @Param('format_code') format_code: string,
    @Param('concept_code') concept_code: string,
  ) {
    const ctx = (await this.context('write'))!;
    return this.response_service.updated(
      await this.config_service.restoreConcept(ctx, year, format_code, concept_code),
      'Concepto restaurado a los valores por defecto',
    );
  }

  private async context(access: ExogenousConfigAccess) {
    const organization_id = RequestContextService.getOrganizationId();
    const store_id = RequestContextService.getStoreId();
    if (!organization_id || !store_id) {
      throw new VendixHttpException(ErrorCodes.AUTH_PERM_001);
    }
    return this.scope_service.resolve({
      caller: 'store',
      access,
      organization_id,
      store_id,
      user_id: RequestContextService.getUserId() ?? null,
    });
  }
}
