import { pipeline } from 'node:stream/promises';
import { Body, Controller, Get, HttpCode, Logger, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import type { Response } from 'express';
import { XLSX_CONTENT_TYPE } from '@common/reports/report-response.util';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { IMPORT_PERMISSIONS } from '../contracts/imports-contract';
import { SkipSubscriptionGate } from '../../subscriptions/decorators/skip-subscription-gate.decorator';
import { AgentImportGuard } from '../vex/agent-import.guard';
import { ImportArchiveFilterDto, SearchImportArchiveEntriesDto, QueryImportArchivesDto } from './dto/import-archive.dto';
import { ImportArchiveExportService } from './import-archive-export.service';
import { ImportArchiveQueryService } from './import-archive-query.service';
import { originalDisposition } from './import-source-archive.controller';

/**
 * The historical archive (§18.2, u6-04): what the previous system had, only to
 * consult it. No route here changes what is kept.
 *
 * Registered BEFORE `ImportsController`, whose `GET :public_id` would take
 * «archive» as an id. The route pattern of `export` is the one its permission
 * is seeded with.
 *
 * Searching rows is a POST so that the document or the name of a third party
 * goes in the body: an address is written whole in the log of nginx. It only reads, so it
 * goes on with the subscription of the store suspended, as every GET does.
 */
@Controller('store/imports/archive')
@UseGuards(PermissionsGuard)
export class ImportArchiveController {
  private readonly logger = new Logger(ImportArchiveController.name);

  constructor(
    private readonly archive: ImportArchiveQueryService,
    private readonly downloads: ImportArchiveExportService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({ summary: 'Conjuntos guardados del sistema anterior' })
  @Get()
  @Permissions(IMPORT_PERMISSIONS.archive_read)
  async list(@Query() query: QueryImportArchivesDto) {
    const { data, total, page, limit } = await this.archive.sets(query);
    return this.responseService.paginated(data, total, page, limit, 'Datos del sistema anterior');
  }

  @ApiOperation({ summary: 'Tipos de dato guardados, con el total de filas de cada uno' })
  @Get('kinds')
  @Permissions(IMPORT_PERMISSIONS.archive_read)
  async kinds() {
    const [kinds, unsaved] = await Promise.all([this.archive.kinds(), this.archive.unsaved()]);
    return this.responseService.success(kinds, 'Datos del sistema anterior por tipo', { unsaved });
  }

  @ApiOperation({ summary: 'Buscar filas de todos los conjuntos de un tipo, de la más reciente a la más antigua' })
  @Post('kinds/:kind/entries')
  @HttpCode(200)
  @SkipSubscriptionGate()
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @Permissions(IMPORT_PERMISSIONS.archive_read)
  async kindEntries(@Param('kind') kind: string, @Body() query: SearchImportArchiveEntriesDto) {
    const { data, ...meta } = await this.archive.kindEntries(kind, query);
    return this.responseService.success(data, 'Filas del sistema anterior', meta);
  }

  @ApiOperation({ summary: 'Estado de una descarga en Excel pedida antes' })
  @Get('exports/:export_id')
  @Permissions(IMPORT_PERMISSIONS.archive_export)
  async exportStatus(@Param('export_id') exportId: string) {
    return this.responseService.success(await this.downloads.status(exportId), 'Estado de la descarga');
  }

  @ApiOperation({ summary: 'Descargar el Excel ya armado' })
  @Get('exports/:export_id/file')
  @Permissions(IMPORT_PERMISSIONS.archive_export)
  async exportFile(@Param('export_id') exportId: string, @Res() res: Response): Promise<void> {
    const { file_name, body, size } = await this.downloads.download(exportId);
    res.set({
      'Content-Type': XLSX_CONTENT_TYPE,
      'Content-Disposition': originalDisposition(file_name),
      ...(size === null ? {} : { 'Content-Length': String(size) }),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    try {
      await pipeline(body, res);
    } catch (error) {
      // Its headers are already gone: the browser sees the download cut.
      this.logger.warn(`Archive export ${exportId} cut while it was sent: ${(error as Error)?.message}`);
    }
  }

  @ApiOperation({ summary: 'Un conjunto, con lo que su hoja traía encima de la tabla' })
  @Get(':archive_id')
  @Permissions(IMPORT_PERMISSIONS.archive_read)
  async set(@Param('archive_id') archiveId: string) {
    return this.responseService.success(await this.archive.set(archiveId), 'Datos del sistema anterior');
  }

  @ApiOperation({ summary: 'Buscar filas de un conjunto por fecha, número, documento o nombre del tercero, total o motivo' })
  @Post(':archive_id/entries')
  @HttpCode(200)
  @SkipSubscriptionGate()
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @Permissions(IMPORT_PERMISSIONS.archive_read)
  async entries(@Param('archive_id') archiveId: string, @Body() query: SearchImportArchiveEntriesDto) {
    const { data, ...meta } = await this.archive.entries(archiveId, query);
    return this.responseService.success(data, 'Filas del sistema anterior', meta);
  }

  @ApiOperation({ summary: 'Una fila completa, con todas sus columnas como venían' })
  @Get(':archive_id/entries/:row')
  @Permissions(IMPORT_PERMISSIONS.archive_read)
  async row(@Param('archive_id') archiveId: string, @Param('row') row: string) {
    return this.responseService.success(await this.archive.row(archiveId, row), 'Fila del sistema anterior');
  }

  @ApiOperation({ summary: 'Pedir el Excel de un conjunto, con los mismos filtros de la búsqueda' })
  @Post(':archive_id/export')
  @HttpCode(202)
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.archive_export)
  async export(@Param('archive_id') archiveId: string, @Body() dto: ImportArchiveFilterDto) {
    return this.responseService.success(await this.downloads.request(archiveId, dto), 'Estamos armando el archivo');
  }
}
