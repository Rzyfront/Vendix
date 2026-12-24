import { IsOptional, IsString } from 'class-validator';
import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';

import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { ResponseService } from '../../../common/responses/response.service';

import { OrgWithholdingTaxService } from './org-withholding-tax.service';
import {
  CreateWithholdingConceptDto,
  CreateUvtValueDto,
  FollowOfficialConceptDto,
  UpdateWithholdingConceptDto,
  CalculateWithholdingDto,
  CalculationsQueryDto,
  LateWithholdingsQueryDto,
} from '../../store/withholding-tax/dto';
import { VendixHttpException } from '../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../common/errors/error-codes';

/**
 * Lee el `?store_id=` opcional sin dejar pasar un `NaN`.
 *
 * `+storeIdRaw` convierte `?store_id=abc` en `NaN`, y un `NaN` no falla: viaja
 * hasta el `where` de Prisma y allí produce un 500 —el cliente formuló mal la
 * petición y la respuesta culpaba al servidor—. No se usa `ParseIntPipe` con
 * `optional: true` porque el pipe sólo omite `undefined`: un `?store_id=` vacío,
 * que hoy significa «sin filtro», pasaría a ser un 400. El contrato se conserva
 * exacto (ausente o vacío ⇒ sin filtro) y sólo se rechaza el texto.
 */
function resolveOptionalStoreId(raw?: string): number | undefined {
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new VendixHttpException(
      ErrorCodes.SYS_INVALID_FIELD_VALUE_001,
      'store_id debe ser el identificador numérico de una tienda.',
      { received: raw },
    );
  }
  return parsed;
}

/** Calculations audit query plus the optional per-store breakdown filter. */
class OrgCalculationsQueryDto extends CalculationsQueryDto {
  @IsOptional()
  @IsString()
  store_id?: string;
}

/** QUI-1142 — retenciones tardías de la organización, opcionalmente de una tienda. */
class OrgLateWithholdingsQueryDto extends LateWithholdingsQueryDto {
  @IsOptional()
  @IsString()
  store_id?: string;
}

/**
 * Org-native withholding-tax controller. Mirrors `/store/withholding-tax`
 * so the ORG_ADMIN frontend can read/write under its own domain.
 *
 * Optional `?store_id=<n>` query forces a per-store breakdown when the org
 * `fiscal_scope=ORGANIZATION` (read paths), or selects the target store
 * when `fiscal_scope=STORE` (read+write paths).
 */
@Controller('organization/withholding-tax')
@UseGuards(PermissionsGuard)
export class OrgWithholdingTaxController {
  constructor(
    private readonly withholdingTax: OrgWithholdingTaxService,
    private readonly responseService: ResponseService,
  ) {}

  // ===== Concepts =====

  @Get('concepts')
  @Permissions('organization:withholding:read')
  async findAllConcepts(@Query('store_id') storeIdRaw?: string) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.findAllConcepts(store_id);
    return this.responseService.success(result);
  }

  @Post('concepts')
  @Permissions('organization:withholding:write')
  async createConcept(
    @Body() dto: CreateWithholdingConceptDto,
    @Query('store_id') storeIdRaw?: string,
  ) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.createConcept(dto, store_id);
    return this.responseService.success(
      result,
      'Withholding concept created successfully',
    );
  }

  @Put('concepts/:id')
  @Permissions('organization:withholding:write')
  async updateConcept(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateWithholdingConceptDto,
    @Query('store_id') storeIdRaw?: string,
  ) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.updateConcept(id, dto, store_id);
    return this.responseService.success(
      result,
      'Withholding concept updated successfully',
    );
  }

  @Delete('concepts/:id')
  @Permissions('organization:withholding:write')
  async deactivateConcept(
    @Param('id', ParseIntPipe) id: number,
    @Query('store_id') storeIdRaw?: string,
  ) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.deactivateConcept(id, store_id);
    return this.responseService.success(
      result,
      'Withholding concept deactivated successfully',
    );
  }

  // ===== Tabla oficial (QUI-1208) =====

  @Get('official-concepts')
  @Permissions('organization:withholding:read')
  async findOfficialConcepts(@Query('store_id') storeIdRaw?: string) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.findOfficialConcepts(store_id);
    return this.responseService.success(result);
  }

  @Post('official-concepts/:code/follow')
  @Permissions('organization:withholding:write')
  async followOfficialConcept(
    @Param('code') code: string,
    @Body() dto: FollowOfficialConceptDto,
    @Query('store_id') storeIdRaw?: string,
  ) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.followOfficialConcept(
      code,
      dto.concept_id,
      store_id,
    );
    return this.responseService.success(result);
  }

  @Delete('concepts/:id/official')
  @Permissions('organization:withholding:write')
  async unfollowOfficialConcept(
    @Param('id', ParseIntPipe) id: number,
    @Query('store_id') storeIdRaw?: string,
  ) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.unfollowOfficialConcept(
      id,
      store_id,
    );
    return this.responseService.success(result);
  }

  // ===== UVT Values =====

  @Get('uvt-values')
  @Permissions('organization:withholding:read')
  async findAllUvt(@Query('store_id') storeIdRaw?: string) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.findAllUvt(store_id);
    return this.responseService.success(result);
  }

  @Post('uvt-values')
  @Permissions('organization:withholding:write')
  async createUvt(
    @Body() body: CreateUvtValueDto,
    @Query('store_id') storeIdRaw?: string,
  ) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.createUvt(body, store_id);
    return this.responseService.success(result, 'UVT value saved successfully');
  }

  @Delete('uvt-values/:year')
  @Permissions('organization:withholding:write')
  async removeUvt(
    @Param('year', ParseIntPipe) year: number,
    @Query('store_id') storeIdRaw?: string,
  ) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.removeUvt(year, store_id);
    return this.responseService.success(result, 'UVT override removed');
  }

  // ===== Calculate =====

  @Post('calculate')
  @Permissions('organization:withholding:read')
  async calculateWithholding(
    @Body() dto: CalculateWithholdingDto,
    @Query('store_id') storeIdRaw?: string,
  ) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.calculateWithholding(
      dto,
      store_id,
    );
    return this.responseService.success(result);
  }

  // ===== Calculations audit =====

  @Get('calculations')
  @Permissions('organization:withholding:read')
  async findAllCalculations(@Query() query: OrgCalculationsQueryDto) {
    const { store_id: storeIdRaw, ...filters } = query;
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.findAllCalculations(
      filters,
      store_id,
    );
    return this.responseService.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
    );
  }

  // ===== Certificates (art. 381 ET — practiced withholdings only) =====

  @Get('certificates/:supplierId')
  @Permissions('organization:withholding:read')
  async generateCertificate(
    @Param('supplierId', ParseIntPipe) supplier_id: number,
    @Query('year') yearRaw?: string,
    @Query('store_id') storeIdRaw?: string,
  ) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const year = yearRaw ? Number(yearRaw) : new Date().getFullYear();
    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      throw new VendixHttpException(
        ErrorCodes.WHT_CALCULATION_ERROR,
        'year debe ser un año gravable de 4 dígitos entre 2000 y 2100.',
      );
    }
    const result = await this.withholdingTax.generateCertificate(
      supplier_id,
      year,
      store_id,
    );
    return this.responseService.success(result);
  }

  // ===== Retención tardía (QUI-1142) =====

  /**
   * Todas las retenciones tardías de la organización, cada una con su tienda
   * (`store_id`, `store_name`). `?store_id=` deja solo las de esa tienda. Solo
   * lectura: las resuelve la tienda dueña de la compra.
   */
  @Get('late')
  @Permissions('organization:withholding:read')
  async listLateWithholdings(@Query() query: OrgLateWithholdingsQueryDto) {
    const { store_id: storeIdRaw, ...filters } = query;
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.listLateWithholdings(
      filters,
      store_id,
    );
    return this.responseService.success(result);
  }

  // ===== Stats =====

  @Get('stats')
  @Permissions('organization:withholding:read')
  async getStats(@Query('store_id') storeIdRaw?: string) {
    const store_id = resolveOptionalStoreId(storeIdRaw);
    const result = await this.withholdingTax.getStats(store_id);
    return this.responseService.success(result);
  }
}
