import { Controller, Get, Param, Res, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import type { Response } from 'express';
import { sendXlsxReport } from '@common/reports/report-response.util';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { IMPORT_PERMISSIONS } from '../contracts/imports-contract';
import { ImportReportsService, type ImportReportFile } from './import-reports.service';

/**
 * Downloads of a run (§11.1, §13.5; u2-08). Reads: `store:imports:use` (own
 * runs) or `store:imports:read` (others'); the service adds the read
 * permission of each table's module; tables left out for lack of it are named
 * in the «Aviso» sheet of the file. XLSX only (vendix-report-xlsx).
 */
@Controller('store/imports')
@UseGuards(PermissionsGuard)
export class ImportReportsController {
  constructor(private readonly reports: ImportReportsService) {}

  @ApiOperation({ summary: 'Descargar lo importado (XLSX, mientras se pueda deshacer)' })
  @Get(':public_id/export/imported')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async imported(@Param('public_id') publicId: string, @Res() res: Response): Promise<void> {
    this.send(res, await this.reports.imported(publicId));
  }

  @ApiOperation({ summary: 'Descargar las filas con error (XLSX)' })
  @Get(':public_id/export/errors')
  @Permissions(IMPORT_PERMISSIONS.use, IMPORT_PERMISSIONS.read)
  async errors(@Param('public_id') publicId: string, @Res() res: Response): Promise<void> {
    this.send(res, await this.reports.errors(publicId));
  }

  private send(res: Response, file: ImportReportFile): void {
    sendXlsxReport(res, file.buffer, file.filename);
  }
}
