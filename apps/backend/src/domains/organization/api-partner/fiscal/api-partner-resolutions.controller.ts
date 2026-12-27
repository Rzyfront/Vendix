import {
  Body,
  Controller,
  Delete,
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
import { ApiTags } from '@nestjs/swagger';

import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { ArchiveResolutionDto } from '../../../store/invoicing/resolutions/dto/archive-resolution.dto';
import { CheckNotePrefixQueryDto } from '../../../store/invoicing/resolutions/dto/check-note-prefix-query.dto';
import { CreateResolutionDto } from '../../../store/invoicing/resolutions/dto/create-resolution.dto';
import { ListResolutionsQueryDto } from '../../../store/invoicing/resolutions/dto/list-resolutions-query.dto';
import { UpdateResolutionDto } from '../../../store/invoicing/resolutions/dto/update-resolution.dto';
import { TenantResolutionsController } from '../../../superadmin/tenant-config/tenant-resolutions.controller';

import { API_PARTNER_FISCAL_PERMISSION as P } from './api-partner-fiscal-capabilities.util';

const STORES = 'stores' as const;

/**
 * Resoluciones y numeraciones DIAN de un comercio del aliado (C2b).
 *
 * Delega en `TenantResolutionsController` de super admin con
 * `ApiPartnerStoreContextRunner` (ver `ApiPartnerFiscalModule`): misma
 * validación de prefijos, mismas protecciones de borrado y la clave técnica
 * nunca viaja en la respuesta. Solo owner/admin del aliado.
 */
@ApiTags('Aliado API - Configurar DIAN')
@Controller('organization/api-partner/merchants/:merchantId/invoicing/resolutions')
@UseGuards(PermissionsGuard, RolesGuard)
@Roles(UserRole.OWNER, UserRole.ADMIN)
export class ApiPartnerResolutionsController {
  constructor(private readonly rail: TenantResolutionsController) {}

  @Get()
  @Permissions(P.resolutionsRead)
  list(
    @Param('merchantId', ParseIntPipe) id: number,
    @Query() query: ListResolutionsQueryDto,
  ) {
    return this.rail.list(STORES, id, query);
  }

  @Get('in-use')
  @Permissions(P.resolutionsRead)
  inUse(@Param('merchantId', ParseIntPipe) id: number) {
    return this.rail.inUse(STORES, id);
  }

  @Get('note-prefix')
  @Permissions(P.resolutionsRead)
  checkNotePrefix(
    @Param('merchantId', ParseIntPipe) id: number,
    @Query() query: CheckNotePrefixQueryDto,
  ) {
    return this.rail.checkNotePrefix(STORES, id, query);
  }

  @Get(':resolutionId')
  @Permissions(P.resolutionsRead)
  findOne(
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('resolutionId', ParseIntPipe) resolutionId: number,
  ) {
    return this.rail.findOne(STORES, id, resolutionId);
  }

  @Post()
  @Permissions(P.resolutionsWrite)
  @HttpCode(HttpStatus.CREATED)
  create(
    @Param('merchantId', ParseIntPipe) id: number,
    @Body() dto: CreateResolutionDto,
  ) {
    return this.rail.create(STORES, id, dto);
  }

  @Patch(':resolutionId')
  @Permissions(P.resolutionsWrite)
  update(
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('resolutionId', ParseIntPipe) resolutionId: number,
    @Body() dto: UpdateResolutionDto,
  ) {
    return this.rail.update(STORES, id, resolutionId, dto);
  }

  @Post(':resolutionId/archive')
  @Permissions(P.resolutionsWrite)
  @HttpCode(HttpStatus.OK)
  archive(
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('resolutionId', ParseIntPipe) resolutionId: number,
    @Body() dto: ArchiveResolutionDto,
  ) {
    return this.rail.archive(STORES, id, resolutionId, dto);
  }

  @Delete(':resolutionId')
  @Permissions(P.resolutionsWrite)
  remove(
    @Param('merchantId', ParseIntPipe) id: number,
    @Param('resolutionId', ParseIntPipe) resolutionId: number,
  ) {
    return this.rail.remove(STORES, id, resolutionId);
  }
}
