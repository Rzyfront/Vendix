import { Body, Controller, Get, Param, Put, Query, Res, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import type { Response } from 'express';
import { sendPdfReport, sendXlsxReport } from '@common/reports/report-response.util';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { IMPORT_PERMISSIONS } from '../../contracts/imports-contract';
import { AgentImportGuard } from '../../vex/agent-import.guard';
import { QueryMissingRowsDto, SaveMigrationImportsDto, SaveSourceTotalDto } from './dto/reconciliation.dto';
import { ReconciliationService } from './reconciliation.service';

/**
 * Informe de cuadre contra el sistema anterior (§18.2, S26b; u6-13). Reads as
 * the rest of the import: its author, or whoever has `store:imports:read`;
 * each line also asks for the read permission of its module. Only the author
 * writes totals or says which imports are of the same migration; the ones of
 * other people come in while they are in no other report, and it is said.
 */
@Controller('store/imports/:public_id/reconciliation')
@UseGuards(PermissionsGuard)
export class ReconciliationController {
  constructor(
    private readonly reconciliation: ReconciliationService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({ summary: 'Totales del sistema anterior y de Vendix' })
  @Get()
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async view(@Param('public_id') publicId: string) {
    return this.responseService.success(await this.reconciliation.view(publicId));
  }

  @ApiOperation({ summary: 'Filas de una línea que no quedaron en Vendix' })
  @Get('rows')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async rows(@Param('public_id') publicId: string, @Query() query: QueryMissingRowsDto) {
    const { data, total, page, limit } = await this.reconciliation.rows(publicId, query);
    return this.responseService.paginated(data, total, page, limit);
  }

  @ApiOperation({ summary: 'Descargar el informe (PDF)' })
  @Get('pdf')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async pdf(@Param('public_id') publicId: string, @Res() res: Response): Promise<void> {
    const file = await this.reconciliation.pdf(publicId);
    sendPdfReport(res, file.buffer, file.filename);
  }

  @ApiOperation({ summary: 'Descargar el informe (XLSX)' })
  @Get('xlsx')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async xlsx(@Param('public_id') publicId: string, @Res() res: Response): Promise<void> {
    const file = await this.reconciliation.xlsx(publicId);
    sendXlsxReport(res, file.buffer, file.filename);
  }

  @ApiOperation({ summary: 'Importaciones que pueden ser de la misma migración' })
  @Get('imports')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async imports(@Param('public_id') publicId: string) {
    return this.responseService.success(await this.reconciliation.imports(publicId));
  }

  @ApiOperation({ summary: 'Decir qué importaciones son de la misma migración' })
  @Put('imports')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async group(@Param('public_id') publicId: string, @Body() dto: SaveMigrationImportsDto) {
    return this.responseService.success(await this.reconciliation.group(publicId, dto.public_ids), 'Informe actualizado');
  }

  @ApiOperation({ summary: 'Escribir o quitar un total del sistema anterior' })
  @Put('source-totals')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async sourceTotal(@Param('public_id') publicId: string, @Body() dto: SaveSourceTotalDto) {
    return this.responseService.success(await this.reconciliation.saveTotal(publicId, dto.line, dto.amount), 'Total guardado');
  }
}
