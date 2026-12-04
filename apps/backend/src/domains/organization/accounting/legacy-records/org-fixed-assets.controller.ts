import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';

import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '../../../../common/responses/response.service';
import { UpdateFixedAssetDto } from '../../../store/accounting/fixed-assets/dto/update-fixed-asset.dto';
import { QueryFixedAssetsDto } from '../../../store/accounting/fixed-assets/dto/query-fixed-assets.dto';
import { DisposeAssetDto } from '../../../store/accounting/fixed-assets/dto/dispose-asset.dto';
import { OrgLegacyRecordsService } from './org-legacy-records.service';

/**
 * F1 r4 P1-1: activos fijos de la organización (`store_id null`), editables
 * solo desde aquí. La lectura incluye los de las tiendas; la escritura, solo
 * los de la organización.
 */
@Controller('organization/accounting/fixed-assets')
@UseGuards(PermissionsGuard)
export class OrgFixedAssetsController {
  constructor(
    private readonly records: OrgLegacyRecordsService,
    private readonly responseService: ResponseService,
  ) {}

  @Get()
  @Permissions('organization:accounting:fixed_assets:read')
  async findAll(@Query() query: QueryFixedAssetsDto) {
    const result = await this.records.findAllFixedAssets(query);
    return this.responseService.paginated(
      result.data,
      result.meta.total,
      result.meta.page,
      result.meta.limit,
    );
  }

  @Get(':id')
  @Permissions('organization:accounting:fixed_assets:read')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.records.findOneFixedAsset(id),
    );
  }

  @Patch(':id')
  @Permissions('organization:accounting:fixed_assets:write')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateFixedAssetDto,
  ) {
    return this.responseService.success(
      await this.records.updateFixedAsset(id, dto),
      'Activo fijo actualizado',
    );
  }

  @Post(':id/retire')
  @Permissions('organization:accounting:fixed_assets:write')
  @HttpCode(HttpStatus.OK)
  async retire(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.records.retireFixedAsset(id),
      'Activo fijo dado de baja',
    );
  }

  @Post(':id/dispose')
  @Permissions('organization:accounting:fixed_assets:write')
  @HttpCode(HttpStatus.OK)
  async dispose(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: DisposeAssetDto,
  ) {
    return this.responseService.success(
      await this.records.disposeFixedAsset(id, dto),
      'Activo fijo enajenado',
    );
  }
}
