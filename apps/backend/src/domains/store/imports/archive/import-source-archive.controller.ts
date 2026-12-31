import { pipeline } from 'node:stream/promises';
import { Body, Controller, Delete, Get, Logger, Param, Res, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';
import type { Response } from 'express';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { IMPORT_PERMISSIONS } from '../contracts/imports-contract';
import { ImportSourceArchiveService } from './import-source-archive.service';
import { AgentImportGuard } from '../vex/agent-import.guard';

export class DeleteImportOriginalDto {
  @ApiProperty({ description: 'ELIMINAR' })
  @IsString()
  @MaxLength(20)
  typed_confirmation: string;
}

/**
 * `Content-Disposition` of a file with the name the person gave it: always
 * `attachment` (never opened in the browser with the panel's origin).
 */
export function originalDisposition(fileName: string): string {
  const ascii = fileName
    .normalize('NFD')
    .replace(/[^\x20-\x7e]/g, '')
    .replace(/["\\/%;]/g, '_')
    .trim();
  const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii || 'archivo'}"; filename*=UTF-8''${encoded}`;
}

/**
 * The kept original of an import (D21, §18.2, u6-01). The backend reads and
 * sends the file; there is no signed URL. The route pattern is the one the
 * permissions are seeded with.
 */
@Controller('store/imports')
@UseGuards(PermissionsGuard)
export class ImportSourceArchiveController {
  private readonly logger = new Logger(ImportSourceArchiveController.name);

  constructor(
    private readonly archive: ImportSourceArchiveService,
    private readonly responseService: ResponseService,
  ) {}

  @ApiOperation({ summary: 'Descargar el archivo original de una importación' })
  @Get(':public_id/sources/:source_id/original')
  @Permissions(IMPORT_PERMISSIONS.archive_read)
  async download(
    @Param('public_id') publicId: string,
    @Param('source_id') sourceId: string,
    @Res() res: Response,
  ): Promise<void> {
    const file = await this.archive.download(publicId, sourceId);
    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': originalDisposition(file.file_name),
      'Content-Length': String(file.size),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    try {
      await pipeline(file.body, res);
    } catch (error) {
      // Its headers are already gone: the browser sees the download cut.
      this.logger.warn(`Original ${sourceId} of ${publicId} cut while it was sent: ${(error as Error)?.message}`);
    }
  }

  @ApiOperation({ summary: 'Eliminar el archivo original (escribir ELIMINAR); lo cargado no cambia' })
  @Delete(':public_id/sources/:source_id/original')
  @AgentImportGuard('importer_only')
  @Permissions(IMPORT_PERMISSIONS.archive_delete)
  async remove(
    @Param('public_id') publicId: string,
    @Param('source_id') sourceId: string,
    @Body() dto: DeleteImportOriginalDto,
  ) {
    const deleted = await this.archive.remove(publicId, sourceId, dto.typed_confirmation);
    return this.responseService.success(deleted, 'Archivo original eliminado');
  }
}
