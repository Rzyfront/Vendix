import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import { AiScanJobService } from '@common/ai-scan-jobs/ai-scan-job.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import {
  AiAccessGuard,
  RequireAIFeature,
} from '../../subscriptions/guards/ai-access.guard';
import { ScanSupportDocumentDto } from './dto/scan-support-document.dto';
import { SupportDocumentScannerService } from './support-document-scanner.service';
import {
  enqueueSupportDocumentScan,
  SUPPORT_DOCUMENT_SCAN_UPLOAD_MAX_COUNT,
  SUPPORT_DOCUMENT_SCAN_UPLOAD_OPTIONS,
} from './support-document-scan-files.util';

/**
 * QUI-1548 — lee con IA una cuenta de cobro, cotización o factura y propone el
 * documento soporte. Solo encola: el resultado se consulta en
 * `GET ai-scan-jobs/:jobId` y nada se crea ni se envía a la DIAN.
 *
 * Registrado ANTES que `InvoicingController`, que monta `:id/...` en el mismo
 * prefijo.
 */
@Controller('store/invoicing/scan-support-document')
@UseGuards(PermissionsGuard)
export class SupportDocumentScanController {
  constructor(
    private readonly scanner: SupportDocumentScannerService,
    private readonly aiScanJobs: AiScanJobService,
    private readonly responses: ResponseService,
  ) {}

  @Post('async')
  @Permissions('invoicing:write')
  @RequireAIFeature('async_queue')
  @UseGuards(AiAccessGuard)
  @HttpCode(HttpStatus.ACCEPTED)
  @UseInterceptors(
    FilesInterceptor(
      'files',
      SUPPORT_DOCUMENT_SCAN_UPLOAD_MAX_COUNT,
      SUPPORT_DOCUMENT_SCAN_UPLOAD_OPTIONS,
    ),
  )
  async scanAsync(
    @UploadedFiles() files: Express.Multer.File[],
    @Body() dto: ScanSupportDocumentDto,
  ) {
    const { job_id } = await enqueueSupportDocumentScan(
      { scanner: this.scanner, aiScanJobs: this.aiScanJobs },
      files,
      dto?.text,
      'store',
    );
    return this.responses.success({ job_id }, 'Lectura encolada');
  }
}
