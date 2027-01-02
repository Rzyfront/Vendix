import { Body, Controller, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { IMPORT_PERMISSIONS } from '../contracts/imports-contract';
import { AgentImportGuard } from '../vex/agent-import.guard';
import { ImportFromArchiveDto } from './dto/import-from-archive.dto';
import { ImportFromArchiveService } from './import-from-archive.service';

/**
 * «Importar ahora» (§18.2, u6-16): a set that was only kept to consult and that
 * Vendix loads now. Registered BEFORE `ImportsController`, whose
 * `POST :public_id/…` routes would take «archive» as an id.
 */
@Controller('store/imports/archive')
@UseGuards(PermissionsGuard)
export class ImportFromArchiveController {
  constructor(
    private readonly importer: ImportFromArchiveService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({ summary: 'Importar ahora: crea una importación desde el archivo original guardado' })
  @Post(':archive_id/import')
  @HttpCode(200)
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async import(@Param('archive_id') archiveId: string, @Body() dto: ImportFromArchiveDto) {
    return this.responseService.success(await this.importer.start(archiveId, dto.again === true), 'Estamos analizando tu archivo');
  }
}
