import { Controller, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { IMPORT_PERMISSIONS } from '../../contracts/imports-contract';
import { ImportRunViewService } from '../../staging/import-run-view.service';
import { ImportReceivedXmlService } from './import-received-xml.service';
import { AgentImportGuard } from '../../vex/agent-import.guard';

/**
 * «Registrar en Documentos recibidos» (u3-18, §5.3.3). The guard asks
 * `store:imports:use`; the service adds the author rule and the permission of
 * Received documents (403), and the tenant (404).
 */
@Controller('store/imports')
@UseGuards(PermissionsGuard)
export class ImportReceivedXmlController {
  constructor(
    private readonly receivedXml: ImportReceivedXmlService,
    private readonly views: ImportRunViewService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({ summary: 'Registrar en Documentos recibidos el XML que trajo la importación (o reintentarlo)' })
  @Post(':public_id/tables/:table_id/received-document')
  @AgentImportGuard('importer_only')
  @HttpCode(HttpStatus.OK)
  @Permissions(IMPORT_PERMISSIONS.use)
  async register(@Param('public_id') publicId: string, @Param('table_id') tableId: string) {
    const { run } = await this.receivedXml.register(publicId, tableId);
    return this.responseService.success(await this.views.view(run), 'Documento registrado en Documentos recibidos');
  }
}
