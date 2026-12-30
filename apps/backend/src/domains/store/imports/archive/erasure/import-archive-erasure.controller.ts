import { Body, Controller, Delete, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { IMPORT_PERMISSIONS } from '../../contracts/imports-contract';
import { SkipSubscriptionGate } from '../../../subscriptions/decorators/skip-subscription-gate.decorator';
import { AgentImportGuard } from '../../vex/agent-import.guard';
import { ImportArchiveSetDeleteDto, ImportPersonEraseDto, ImportPersonPreviewDto } from '../dto/import-archive-erasure.dto';
import { ImportArchiveSetErasureService } from './import-archive-set-erasure.service';
import { ImportPersonErasureService } from './import-person-erasure.service';

/** Deleting from the archive (§18.2, u6-14). Registered BEFORE `ImportsController`, as `ImportArchiveController`. */
@Controller('store/imports/archive')
@UseGuards(PermissionsGuard)
export class ImportArchiveErasureController {
  constructor(
    private readonly sets: ImportArchiveSetErasureService,
    private readonly people: ImportPersonErasureService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({ summary: 'Qué tiene la tienda de una persona, por su documento; no cambia nada' })
  @Post('erasure/preview')
  @HttpCode(200)
  @SkipSubscriptionGate()
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.archive_delete)
  async preview(@Body() dto: ImportPersonPreviewDto) {
    return this.responseService.success(await this.people.preview(dto), 'Datos de esta persona');
  }

  @ApiOperation({ summary: 'Borrar los datos de una persona (escribir ELIMINAR); se repite con `after` mientras haya `next`' })
  @Post('erasure')
  @HttpCode(200)
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.archive_delete)
  async erase(@Body() dto: ImportPersonEraseDto) {
    return this.responseService.success(await this.people.erase(dto), 'Datos eliminados');
  }

  @ApiOperation({ summary: 'Eliminar un conjunto completo (escribir ELIMINAR); lo cargado en Vendix no cambia' })
  @Delete(':archive_id')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.archive_delete)
  async remove(@Param('archive_id') archiveId: string, @Body() dto: ImportArchiveSetDeleteDto) {
    return this.responseService.success(await this.sets.remove(archiveId, dto), 'Datos eliminados');
  }
}
