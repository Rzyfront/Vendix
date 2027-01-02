import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UploadedFile,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor, FilesInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { ResponseService } from '../../../../common/responses/response.service';
import { VendorSupportDocumentsService } from './vendor-support-documents.service';
import { VendorSupportFiscalService } from './vendor-support-fiscal.service';
import { VendorSupportPdfService } from './vendor-support-pdf.service';
import { VendorSupportAdjustmentsService } from './vendor-support-adjustments.service';
import {
  PreviewVendorSupportAdjustmentDto,
  SendVendorSupportAdjustmentDto,
} from './dto/vendor-support-adjustment.dto';
import { CreateVendorSupportDocumentDto } from './dto/create-vendor-support-document.dto';
import { UpdateVendorSupportDocumentDto } from './dto/update-vendor-support-document.dto';
import { QueryVendorSupportDocumentDto } from './dto/query-vendor-support-document.dto';
import {
  PatchVendorSupportFiscalConfigDto,
  RetryVendorSupportFiscalDto,
  VendorSupportFiscalQueryDto,
} from './dto/vendor-support-fiscal.dto';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { AiScanJobService } from '../../../../common/ai-scan-jobs/ai-scan-job.service';
import { SupportDocumentScannerService } from '../../../store/invoicing/support-document-scan/support-document-scanner.service';
import {
  enqueueSupportDocumentScan,
  SUPPORT_DOCUMENT_SCAN_UPLOAD_MAX_COUNT,
  SUPPORT_DOCUMENT_SCAN_UPLOAD_OPTIONS,
} from '../../../store/invoicing/support-document-scan/support-document-scan-files.util';
import { ScanSupportDocumentDto } from '../../../store/invoicing/support-document-scan/dto/scan-support-document.dto';

@Controller('super-admin/fiscal/invoicing/inbound')
@UseGuards(PermissionsGuard, RolesGuard)
@Roles(UserRole.SUPER_ADMIN)
export class VendorSupportDocumentsController {
  constructor(
    private readonly service: VendorSupportDocumentsService,
    private readonly fiscalService: VendorSupportFiscalService,
    private readonly pdfService: VendorSupportPdfService,
    private readonly adjustments: VendorSupportAdjustmentsService,
    private readonly response: ResponseService,
    private readonly scanner: SupportDocumentScannerService,
    private readonly aiScanJobs: AiScanJobService,
  ) {}

  /**
   * QUI-1548 — lee con IA el soporte de una compra de Vendix. Solo encola; el
   * resultado se consulta en `GET ai-scan-jobs/:jobId` y nada se crea.
   */
  @Post('scan/async')
  @Permissions('superadmin:fiscal:invoicing')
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
    return this.response.success(
      await enqueueSupportDocumentScan(
        { scanner: this.scanner, aiScanJobs: this.aiScanJobs },
        files,
        dto?.text,
        'platform',
      ),
      'Lectura encolada',
    );
  }

  // ─────────────────────────────────────────────────────────
  // Fiscal config + transmissions (must be declared BEFORE
  // dynamic ':id' routes so Express does not capture
  // 'fiscal' / 'transmissions' as an id).
  // ─────────────────────────────────────────────────────────

  @Get('fiscal/config')
  @Permissions('superadmin:fiscal:invoicing')
  async getFiscalConfig() {
    return this.response.success(await this.fiscalService.getConfig());
  }

  @Patch('fiscal/config')
  @Permissions('superadmin:fiscal:invoicing')
  async patchFiscalConfig(
    @Body() dto: PatchVendorSupportFiscalConfigDto,
  ) {
    const userId = RequestContextService.getUserId() ?? null;
    return this.response.updated(
      await this.fiscalService.patchConfig(dto, userId),
      'Vendor support fiscal configuration saved',
    );
  }

  @Get('transmissions')
  @Permissions('superadmin:fiscal:invoicing')
  async listTransmissions(
    @Query() query: VendorSupportFiscalQueryDto,
  ) {
    const result = await this.fiscalService.listTransmissions(query);
    return this.response.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
      'Vendor support fiscal transmissions retrieved',
    );
  }

  @Post('transmissions/:id/retry')
  @Permissions('superadmin:fiscal:invoicing')
  @HttpCode(HttpStatus.OK)
  async retryTransmission(
    @Param('id', ParseIntPipe) id: number,
    @Body() _dto: RetryVendorSupportFiscalDto,
  ) {
    return this.response.success(
      await this.fiscalService.retryTransmission(id),
      'Vendor support fiscal transmission retry requested',
    );
  }

  @Get()
  @Permissions('superadmin:fiscal:invoicing')
  async findAll(@Query() query: QueryVendorSupportDocumentDto) {
    const result = await this.service.findAll(query);
    return this.response.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
    );
  }

  @Get(':id')
  @Permissions('superadmin:fiscal:invoicing')
  async findOne(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.findOne(id));
  }

  /** Representación gráfica de un documento aceptado por la DIAN. */
  @Get(':id/pdf')
  @Permissions('superadmin:fiscal:invoicing')
  async getPdf(
    @Param('id', ParseIntPipe) id: number,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, file_name } = await this.pdfService.render(id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${file_name}"`);
    res.send(buffer);
  }

  /** Enlace temporal al PDF que entregó el proveedor. */
  @Get(':id/attachment')
  @Permissions('superadmin:fiscal:invoicing')
  async getAttachment(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.getAttachment(id));
  }

  // ── Notas de ajuste (QUI-1381) ───────────────────────────

  @Get(':id/adjustment-notes')
  @Permissions('superadmin:fiscal:invoicing')
  async getAdjustments(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.adjustments.overview(id));
  }

  /** Qué cambia si se envía: no guarda ni envía nada. */
  @Post(':id/adjustment-notes/preview')
  @Permissions('superadmin:fiscal:invoicing')
  @HttpCode(HttpStatus.OK)
  async previewAdjustment(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: PreviewVendorSupportAdjustmentDto,
  ) {
    return this.response.success(await this.adjustments.preview(id, dto));
  }

  /** Crea la nota, o corrige la rechazada con su mismo número, y la envía. */
  @Post(':id/adjustment-notes')
  @Permissions('superadmin:fiscal:invoicing')
  @HttpCode(HttpStatus.OK)
  async sendAdjustment(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SendVendorSupportAdjustmentDto,
  ) {
    return this.response.success(
      await this.adjustments.send(
        id,
        dto,
        RequestContextService.getUserId() ?? null,
      ),
    );
  }

  @Post(':id/adjustment-notes/:noteId/confirm')
  @Permissions('superadmin:fiscal:invoicing')
  @HttpCode(HttpStatus.OK)
  async confirmAdjustment(
    @Param('id', ParseIntPipe) id: number,
    @Param('noteId', ParseIntPipe) note_id: number,
  ) {
    return this.response.success(
      await this.adjustments.confirm(
        id,
        note_id,
        RequestContextService.getUserId() ?? null,
      ),
    );
  }

  /** Cierra una nota rechazada o sin enviar que no se va a corregir. */
  @Post(':id/adjustment-notes/:noteId/discard')
  @Permissions('superadmin:fiscal:invoicing')
  @HttpCode(HttpStatus.OK)
  async discardAdjustment(
    @Param('id', ParseIntPipe) id: number,
    @Param('noteId', ParseIntPipe) note_id: number,
  ) {
    return this.response.success(await this.adjustments.discard(id, note_id));
  }

  @Post(':id/adjustment-notes/:noteId/post-entry')
  @Permissions('superadmin:fiscal:invoicing')
  @HttpCode(HttpStatus.OK)
  async postAdjustmentEntry(
    @Param('id', ParseIntPipe) id: number,
    @Param('noteId', ParseIntPipe) note_id: number,
  ) {
    return this.response.success(
      await this.adjustments.postEntry(
        id,
        note_id,
        RequestContextService.getUserId() ?? null,
      ),
    );
  }

  @Get(':id/adjustment-notes/:noteId/pdf')
  @Permissions('superadmin:fiscal:invoicing')
  async getAdjustmentPdf(
    @Param('id', ParseIntPipe) id: number,
    @Param('noteId', ParseIntPipe) note_id: number,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, file_name } = await this.pdfService.renderAdjustment(
      id,
      note_id,
    );
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${file_name}"`);
    res.send(buffer);
  }

  @Post()
  @Permissions('superadmin:fiscal:invoicing')
  @HttpCode(HttpStatus.CREATED)
  async create(
    @Body() dto: CreateVendorSupportDocumentDto,
    @Req() req: any,
  ) {
    const userId = (req?.user?.id as number | undefined) ?? null;
    return this.response.created(
      await this.service.create(dto, userId),
      'Vendor support document created',
    );
  }

  @Patch(':id')
  @Permissions('superadmin:fiscal:invoicing')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateVendorSupportDocumentDto,
    @Req() req: any,
  ) {
    const userId = (req?.user?.id as number | undefined) ?? null;
    return this.response.updated(
      await this.service.update(id, dto, userId),
      'Vendor support document updated',
    );
  }

  @Post(':id/approve')
  @Permissions('superadmin:fiscal:invoicing')
  @HttpCode(HttpStatus.OK)
  async approve(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    const userId = (req?.user?.id as number | undefined) ?? null;
    return this.response.updated(
      await this.service.approve(id, userId),
      'Vendor support document approved',
    );
  }

  @Post(':id/mark-paid')
  @Permissions('superadmin:fiscal:invoicing')
  @HttpCode(HttpStatus.OK)
  async markPaid(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    const userId = (req?.user?.id as number | undefined) ?? null;
    return this.response.updated(
      await this.service.markPaid(id, userId),
      'Vendor support document marked as paid',
    );
  }

  @Post(':id/void')
  @Permissions('superadmin:fiscal:invoicing')
  @HttpCode(HttpStatus.OK)
  async voidDoc(@Param('id', ParseIntPipe) id: number, @Req() req: any) {
    const userId = (req?.user?.id as number | undefined) ?? null;
    return this.response.updated(
      await this.service.void(id, userId),
      'Vendor support document voided',
    );
  }

  @Post(':id/transmit')
  @Permissions('superadmin:fiscal:invoicing')
  @HttpCode(HttpStatus.OK)
  async transmit(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(
      await this.fiscalService.transmit(id, {
        manual: true,
        source: 'manual',
      }),
      'Vendor support fiscal transmission requested',
    );
  }

  @Post(':id/upload-pdf')
  @Permissions('superadmin:fiscal:invoicing')
  @UseInterceptors(FileInterceptor('file'))
  @HttpCode(HttpStatus.OK)
  async uploadPdf(
    @Param('id', ParseIntPipe) id: number,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.response.updated(
      await this.service.uploadPdf(id, file),
      'PDF uploaded for vendor support document',
    );
  }

  @Delete(':id')
  @Permissions('superadmin:fiscal:invoicing')
  async remove(
    @Param('id', ParseIntPipe) id: number,
    @Req() req: any,
  ) {
    const userId = (req?.user?.id as number | undefined) ?? null;
    await this.service.remove(id, userId);
    return this.response.deleted('Vendor support document deleted');
  }
}
