import { pipeline } from 'node:stream/promises';
import { Body, Controller, Get, HttpCode, Logger, Param, Post, Query, Res, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import type { Response } from 'express';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { IMPORT_PERMISSIONS } from '../../contracts/imports-contract';
import { AgentImportGuard } from '../../vex/agent-import.guard';
import { ImportAttachmentsSaveDto, ImportAttachmentsUploadDto, QueryImportAttachmentsDto } from '../dto/import-archive-attachments.dto';
import { originalDisposition } from '../import-source-archive.controller';
import { ImportArchiveAttachmentsService } from './import-archive-attachments.service';

/** PDFs and images of the previous system (§18.2, u6-14). Registered BEFORE `ImportsController`, as `ImportArchiveController`. */
@Controller('store/imports/archive/:archive_id/attachments')
@UseGuards(PermissionsGuard)
export class ImportArchiveAttachmentsController {
  private readonly logger = new Logger(ImportArchiveAttachmentsController.name);

  constructor(
    private readonly attachments: ImportArchiveAttachmentsService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({ summary: 'Pedir dónde subir el ZIP con los PDF e imágenes' })
  @Post('upload')
  @HttpCode(200)
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async upload(@Param('archive_id') archiveId: string, @Body() dto: ImportAttachmentsUploadDto) {
    return this.responseService.success(await this.attachments.upload(archiveId, dto), 'Sube el ZIP');
  }

  @ApiOperation({ summary: 'Guardar los documentos del ZIP ya subido y enlazarlos por su nombre' })
  @Post()
  @HttpCode(200)
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.use)
  async save(@Param('archive_id') archiveId: string, @Body() dto: ImportAttachmentsSaveDto) {
    return this.responseService.success(await this.attachments.save(archiveId, dto.upload_id), 'Documentos guardados');
  }

  @ApiOperation({ summary: 'Documentos de un conjunto, de una de sus filas o sin vincular' })
  @Get()
  @Permissions(IMPORT_PERMISSIONS.archive_read)
  async list(@Param('archive_id') archiveId: string, @Query() query: QueryImportAttachmentsDto) {
    const { data, ...meta } = await this.attachments.list(archiveId, query);
    return this.responseService.success(data, 'Documentos adjuntos', meta);
  }

  @ApiOperation({ summary: 'Descargar un documento' })
  @Get(':attachment_id/file')
  @Permissions(IMPORT_PERMISSIONS.archive_read)
  async file(@Param('archive_id') archiveId: string, @Param('attachment_id') attachmentId: string, @Res() res: Response): Promise<void> {
    const { file_name, body, size } = await this.attachments.download(archiveId, attachmentId);
    res.set({
      // Never shown by the browser in the address of Vendix, whatever it is.
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': originalDisposition(file_name),
      ...(size === null ? {} : { 'Content-Length': String(size) }),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    try {
      await pipeline(body, res);
    } catch (error) {
      this.logger.warn(`Attachment ${attachmentId} cut while it was sent: ${(error as Error)?.message}`);
    }
  }
}
