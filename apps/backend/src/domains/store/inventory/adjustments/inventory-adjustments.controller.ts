import {
  Controller,
  Get,
  Post,
  Query,
  Param,
  Body,
  HttpCode,
  HttpStatus,
  UseGuards,
  Delete,
  Patch,
  Res,
  UseInterceptors,
  UploadedFile,
  ParseFilePipe,
  MaxFileSizeValidator,
  Req,
  Optional,
  ParseIntPipe,
} from '@nestjs/common';
import { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import {
  ApiTags,
  ApiOperation,
  ApiResponse,
  ApiBearerAuth,
} from '@nestjs/swagger';
import { InventoryAdjustmentsService } from './inventory-adjustments.service';
import { BulkUploadLogsService } from '../../bulk-uploads/bulk-upload-logs.service';
import { BulkUploadJobsService } from '../../bulk-uploads/bulk-upload-jobs.service';
import { snapshotBulkJobUser } from '../../bulk-uploads/bulk-upload-job.util';
import { InventoryAdjustmentsBulkJobHandler } from './inventory-adjustments-bulk-job.handler';
import { BulkAdjustmentsJobDto } from './dto/bulk-adjustments-job.dto';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import { InventoryAdjustmentsBulkService } from './inventory-adjustments-bulk.service';
import { InventoryCountScannerService } from './inventory-count-scanner.service';
import { AiScanJobService } from '@common/ai-scan-jobs/ai-scan-job.service';
import {
  CreateAdjustmentDto,
  AdjustmentQueryDto,
} from './interfaces/inventory-adjustment.interface';
import { BatchCreateAdjustmentsDto } from './dto/batch-create-adjustments.dto';
import {
  BulkAdjustmentUploadDto,
  BulkAdjustmentUploadSessionDto,
} from './dto/bulk-adjustment-upload.dto';
import {
  ProductReservationsQueryDto,
  ReleaseReservationsByProductDto,
} from './dto/release-reservations.dto';
import { ProductReservationsService } from './product-reservations.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RequirePermissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { AgentImportGuard } from '../../imports/vex/agent-import.guard';

@ApiTags('Inventory Adjustments')
@Controller('store/inventory/adjustments')
@UseGuards(PermissionsGuard)
@ApiBearerAuth()
export class InventoryAdjustmentsController {
  constructor(
    private readonly adjustmentsService: InventoryAdjustmentsService,
    private readonly bulkService: InventoryAdjustmentsBulkService,
    private readonly inventoryCountScanner: InventoryCountScannerService,
    private readonly aiScanJobs: AiScanJobService,
    private readonly responseService: ResponseService,
    private readonly bulkUploadLogs: BulkUploadLogsService,
    private readonly productReservations: ProductReservationsService,
    @Optional() private readonly bulkJobs?: BulkUploadJobsService,
    @Optional()
    private readonly jobHandler?: InventoryAdjustmentsBulkJobHandler,
  ) {}

  @Get('bulk/template/download')
  @ApiOperation({
    summary: 'Download Excel template for bulk inventory adjustments',
  })
  @ApiResponse({ status: 200, description: 'Template downloaded successfully' })
  @RequirePermissions('store:inventory:adjustments:read')
  async downloadBulkTemplate(
    @Query('location_id') location_id: string,
    @Query('mode') mode: string,
    @Res() res: Response,
  ) {
    const parsed_location_id = location_id ? parseInt(location_id) : undefined;
    const buffer = await this.bulkService.generateExcelTemplate(
      parsed_location_id,
      mode,
    );

    const filename = `plantilla_ajuste_inventario_${new Date().toISOString().split('T')[0]}.xlsx`;

    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': buffer.length,
    });

    res.end(buffer);
  }

  @Post('bulk/upload')
  @AgentImportGuard('stock', { context: 'inventory_adjustments' })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Bulk inventory adjustment from Excel/CSV file' })
  @ApiResponse({ status: 201, description: 'Bulk adjustment processed' })
  @RequirePermissions('store:inventory:adjustments:create')
  @UseInterceptors(FileInterceptor('file'))
  async uploadBulkAdjustments(
    @UploadedFile(
      new ParseFilePipe({
        validators: [new MaxFileSizeValidator({ maxSize: 20 * 1024 * 1024 })],
      }),
    )
    file: any,
    @Body() upload_dto: BulkAdjustmentUploadDto,
  ) {
    const result = await this.bulkService.uploadFromFile(
      file.buffer,
      upload_dto,
    );
    // QUI-1004 — la carga directa también deja su fila en el registro.
    const fileInfo = await this.bulkUploadLogs.describeFile(
      'inventory_adjustments',
      file.buffer,
      file.originalname,
    );
    await this.bulkUploadLogs.trackUpload(
      'inventory_adjustments',
      fileInfo,
      result,
    );

    if (result.failed > 0) {
      return this.responseService.success(
        result,
        'Ajuste masivo completado con algunos errores',
      );
    }

    return this.responseService.success(
      result,
      'Ajuste masivo completado exitosamente',
    );
  }

  @Post('bulk/analyze')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Analyze a bulk adjustment file (dry-run) and open an S3 session',
  })
  @ApiResponse({ status: 200, description: 'Analysis completed' })
  @RequirePermissions('store:inventory:adjustments:create')
  @UseInterceptors(FileInterceptor('file'))
  async analyzeBulkAdjustments(
    @UploadedFile(
      new ParseFilePipe({
        validators: [new MaxFileSizeValidator({ maxSize: 20 * 1024 * 1024 })],
      }),
    )
    file: any,
    @Body() upload_dto: BulkAdjustmentUploadDto,
  ) {
    const result = await this.bulkService.analyzeFile(file.buffer, upload_dto);
    // QUI-1004 — huella del archivo y aviso si esta tienda ya lo cargó.
    const fileInfo = await this.bulkUploadLogs.describeFile(
      'inventory_adjustments',
      file.buffer,
      file.originalname,
    );
    return this.responseService.success(
      { ...result, ...fileInfo },
      'Analisis completado',
    );
  }

  @Post('bulk/upload-session')
  @AgentImportGuard('stock', { context: 'inventory_adjustments' })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Commit a bulk adjustment session (optionally paginated)',
  })
  @ApiResponse({ status: 201, description: 'Bulk adjustment processed' })
  @RequirePermissions('store:inventory:adjustments:create')
  async uploadBulkAdjustmentsFromSession(
    @Body() body: BulkAdjustmentUploadSessionDto,
  ) {
    const { session_id, offset, limit, file_name, file_hash, ...upload_dto } =
      body;
    const result = await this.bulkService.uploadFromSession(
      session_id,
      upload_dto as BulkAdjustmentUploadDto & { initial_load_ack?: boolean },
      { offset, limit },
    );
    await this.bulkUploadLogs.trackSessionPage(
      'inventory_adjustments',
      session_id,
      { file_name, file_hash },
      result,
    );

    if (result.failed > 0) {
      return this.responseService.success(
        result,
        'Ajuste masivo completado con algunos errores',
      );
    }

    return this.responseService.success(
      result,
      'Ajuste masivo completado exitosamente',
    );
  }

  @Delete('bulk/session/:id')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @ApiOperation({ summary: 'Cancel a bulk adjustment session' })
  @ApiResponse({ status: 200, description: 'Session cancelled' })
  @RequirePermissions('store:inventory:adjustments:create')
  async cancelBulkAdjustmentSession(@Param('id') session_id: string) {
    await this.bulkService.cancelSession(session_id);
    return this.responseService.success(null, 'Sesion cancelada');
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create inventory adjustment' })
  @ApiResponse({ status: 201, description: 'Adjustment created successfully' })
  @RequirePermissions('store:inventory:adjustments:create')
  async createAdjustment(@Body() createAdjustmentDto: CreateAdjustmentDto) {
    const result =
      await this.adjustmentsService.createAdjustment(createAdjustmentDto);
    return this.responseService.success(
      result,
      'Adjustment created successfully',
    );
  }

  @Patch(':id/approve')
  @ApiOperation({ summary: 'Approve inventory adjustment' })
  @ApiResponse({ status: 200, description: 'Adjustment approved successfully' })
  @RequirePermissions('store:inventory:adjustments:approve')
  async approveAdjustment(@Param('id') id: number) {
    // El aprobador NO viaja en el body: se resuelve del contexto en el servicio.
    // Permitir que el cliente declare quién aprueba es el defecto de fondo, y el
    // nombre camelCase que se leía acá nunca coincidió con el snake_case que
    // manda el frontend, así que la columna quedaba en NULL.
    const result = await this.adjustmentsService.approveAdjustment(
      parseInt(id.toString()),
    );
    return this.responseService.success(
      result,
      'Adjustment approved successfully',
    );
  }

  @Get()
  @ApiOperation({ summary: 'Get inventory adjustments with filters' })
  @ApiResponse({
    status: 200,
    description: 'Adjustments retrieved successfully',
  })
  @RequirePermissions('store:inventory:adjustments:read')
  async getAdjustments(@Query() query: AdjustmentQueryDto) {
    const result = await this.adjustmentsService.getAdjustments(query);
    return this.responseService.success(result);
  }

  @Get('search-products')
  @ApiOperation({
    summary: 'Search products with stock at a location for adjustments',
  })
  @ApiResponse({ status: 200, description: 'Products retrieved successfully' })
  @RequirePermissions('store:inventory:adjustments:read')
  async searchProducts(
    @Query('search') search: string,
    @Query('location_id') locationId: number,
    @Query('limit') limit?: number,
  ) {
    const result = await this.adjustmentsService.searchAdjustableProducts(
      search,
      +locationId,
      limit ? +limit : 10,
    );
    return this.responseService.success(result);
  }

  @Post('batch')
  @AgentImportGuard('stock', { context: 'inventory_adjustments' })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Batch create inventory adjustments (draft)' })
  @ApiResponse({ status: 201, description: 'Adjustments created successfully' })
  @RequirePermissions('store:inventory:adjustments:create')
  async batchCreateAdjustments(@Body() dto: BatchCreateAdjustmentsDto) {
    const result = await this.adjustmentsService.batchCreateAdjustments(
      dto.location_id,
      dto.items,
    );
    return this.responseService.success(
      result,
      'Adjustments created successfully',
    );
  }

  @Post('batch-complete')
  @AgentImportGuard('stock', { context: 'inventory_adjustments' })
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Batch create and approve inventory adjustments' })
  @ApiResponse({
    status: 201,
    description: 'Adjustments created and approved successfully',
  })
  @RequirePermissions('store:inventory:adjustments:create')
  async batchCreateAndComplete(@Body() dto: BatchCreateAdjustmentsDto) {
    const result = await this.adjustmentsService.batchCreateAndComplete(
      dto.location_id,
      dto.items,
    );
    return this.responseService.success(
      result,
      'Adjustments created and applied successfully',
    );
  }

  @Post('scan/async')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({
    summary: 'Enqueue inventory count sheet AI scan (async job)',
  })
  @ApiResponse({ status: 202, description: 'Scan enqueued, returns job_id' })
  @RequirePermissions('store:inventory:adjustments:create')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      limits: { fileSize: 120 * 1024 * 1024 },
    }),
  )
  async scanCountAsync(
    @UploadedFile() file: Express.Multer.File,
    @Query('location_id') location_id: string,
  ) {
    const scanFile = file
      ? this.inventoryCountScanner.toScanFile(file)
      : undefined;
    this.inventoryCountScanner.assertValidScanFile(scanFile);
    // El endpoint sincrono no valida pertenencia de la location a la tienda
    // (matchProducts consulta via StorePrismaService, scoped); aqui solo se
    // exige entero positivo.
    const locationId = Number(location_id);
    if (!location_id || !Number.isInteger(locationId) || locationId <= 0) {
      throw new VendixHttpException(ErrorCodes.INV_SCAN_NO_FILE);
    }
    const { job_id } = await this.aiScanJobs.enqueue(
      'inventory_count',
      // `assertValidScanFile` threw above when there was no file.
      [scanFile!],
      { location_id: locationId },
    );
    return this.responseService.success({ job_id }, 'Escaneo encolado');
  }

  @Get('reservations/by-product')
  @ApiOperation({
    summary: 'Active reservations of a product, resolved per order (QUI-575)',
  })
  @ApiResponse({ status: 200, description: 'Reservations retrieved' })
  @RequirePermissions('store:inventory:adjustments:read')
  async getReservationsByProduct(@Query() query: ProductReservationsQueryDto) {
    const result =
      await this.productReservations.getActiveReservationsByProduct(
        query.product_id,
        query.product_variant_id,
      );
    return this.responseService.success(result, 'Reservations retrieved');
  }

  @Post('reservations/:reservationId/release')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Release ONE active reservation (QUI-575)' })
  @ApiResponse({ status: 200, description: 'Reservation released' })
  @RequirePermissions('store:inventory:adjustments:create')
  async releaseReservation(
    @Param('reservationId', ParseIntPipe) reservationId: number,
  ) {
    const result =
      await this.productReservations.releaseReservation(reservationId);
    return this.responseService.success(result, 'Reservation released');
  }

  @Post('reservations/release-by-product')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Release all active reservations for a product' })
  @ApiResponse({
    status: 200,
    description: 'Reservations released successfully',
  })
  @RequirePermissions('store:inventory:adjustments:create')
  async releaseReservationsByProduct(
    @Body() dto: ReleaseReservationsByProductDto,
  ) {
    const result = await this.adjustmentsService.releaseReservationsByProduct(
      dto.product_id,
      dto.product_variant_id,
    );
    return this.responseService.success(
      result,
      'Reservations released successfully',
    );
  }

  @Post('reservations/release-all')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Release all active reservations (emergency administrative tool)',
  })
  @ApiResponse({
    status: 200,
    description: 'All reservations released successfully',
  })
  @RequirePermissions('store:inventory:adjustments:create')
  async releaseAllReservations() {
    const result = await this.adjustmentsService.releaseAllReservations();
    return this.responseService.success(
      result,
      'All reservations released successfully',
    );
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get adjustment by ID' })
  @ApiResponse({
    status: 200,
    description: 'Adjustment retrieved successfully',
  })
  @RequirePermissions('store:inventory:adjustments:read')
  async getAdjustmentById(@Param('id') id: number) {
    const result = await this.adjustmentsService.getAdjustmentById(
      parseInt(id.toString()),
    );
    return this.responseService.success(result);
  }

  @Get('summary/:organizationId')
  @ApiOperation({ summary: 'Get adjustment summary for organization' })
  @ApiResponse({
    status: 200,
    description: 'Adjustment summary retrieved successfully',
  })
  @RequirePermissions('store:inventory:adjustments:read')
  async getAdjustmentSummary(
    @Param('organizationId') organizationId: number,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const result = await this.adjustmentsService.getAdjustmentSummary(
      parseInt(organizationId.toString()),
      startDate ? new Date(startDate) : undefined,
      endDate ? new Date(endDate) : undefined,
    );
    return this.responseService.success(result);
  }

  @Delete(':id')
  @ApiOperation({ summary: 'Delete pending adjustment' })
  @ApiResponse({ status: 200, description: 'Adjustment deleted successfully' })
  @RequirePermissions('store:inventory:adjustments:delete')
  async deleteAdjustment(@Param('id') id: number) {
    await this.adjustmentsService.deleteAdjustment(parseInt(id.toString()));
    return this.responseService.success(
      null,
      'Adjustment deleted successfully',
    );
  }

  /** QUI-1009 — encola el ajuste masivo como trabajo durable (202). */
  @Post('bulk/jobs')
  @AgentImportGuard('stock', { context: 'inventory_adjustments' })
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Enqueue a durable bulk inventory adjustment' })
  @RequirePermissions('store:inventory:adjustments:create')
  async enqueueBulkAdjustmentJob(
    @Body() body: BulkAdjustmentsJobDto,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.jobHandler!.assertSessionExists(body.session_id);
    const view = await this.bulkJobs!.enqueue({
      upload_type: 'inventory_adjustments',
      file_name: body.file_name,
      file_hash: body.file_hash,
      params: {
        session_id: body.session_id,
        location_id: body.location_id,
        adjustment_type: body.adjustment_type,
        description: body.description,
        initial_load_ack: body.initial_load_ack === true,
      },
      user: snapshotBulkJobUser(req.user),
    });
    return this.responseService.success(view, 'Carga encolada');
  }
}
