import { Controller, Get, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { IMPORT_PERMISSIONS } from '../../contracts/imports-contract';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ImportDocumentLinesService } from './import-document-lines.service';
import { AgentImportGuard } from '../../vex/agent-import.guard';

/**
 * «Llevar al asistente» of POP and Remisiones (u3-16, §5.3, §11.1). The
 * guard asks `store:imports:use`; the service adds the author rule and the
 * create permission of POP or Remisiones (403), and the tenant (404).
 */
@Controller('store/imports')
@UseGuards(PermissionsGuard)
export class ImportDocumentLinesController {
  constructor(
    private readonly documentLines: ImportDocumentLinesService,
    private readonly views: ImportRunViewService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({ summary: 'Líneas de documento para el asistente de POP o Remisiones (no escribe)' })
  @Get(':public_id/tables/:table_id/document-lines')
  @Permissions(IMPORT_PERMISSIONS.use)
  async lines(@Param('public_id') publicId: string, @Param('table_id') tableId: string) {
    return this.responseService.success(await this.documentLines.lines(publicId, tableId));
  }

  @ApiOperation({ summary: 'El asistente tomó las líneas: cierra la importación sin escribir (handed_off)' })
  @Post(':public_id/tables/:table_id/handed-off')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async handedOff(@Param('public_id') publicId: string, @Param('table_id') tableId: string) {
    const { run } = await this.documentLines.handOff(publicId, tableId);
    return this.responseService.success(await this.views.view(run), 'Líneas entregadas al asistente');
  }
}
