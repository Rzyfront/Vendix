import {
  Controller,
  Post,
  Body,
  Get,
  Delete,
  Param,
  UseGuards,
  Req,
  UseInterceptors,
  UploadedFile,
  ParseFilePipe,
  MaxFileSizeValidator,
  BadRequestException,
  Query,
  Res,
  Logger,
  HttpCode,
  Optional,
} from '@nestjs/common';
import { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { ProductsBulkService } from './products-bulk.service';
import { BulkUploadLogsService } from '../bulk-uploads/bulk-upload-logs.service';
import { BulkUploadJobsService } from '../bulk-uploads/bulk-upload-jobs.service';
import { snapshotBulkJobUser } from '../bulk-uploads/bulk-upload-job.util';
import { ProductsBulkJobHandler } from './products-bulk-job.handler';
import { BulkProductsJobDto } from './dto/bulk-products-job.dto';
import { ResponseService } from '@common/responses/response.service';
import { VendixHttpException, ErrorCodes } from '@common/errors';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { AuthenticatedRequest } from '@common/interfaces/authenticated-request.interface';
import { RequestContextService } from '@common/context/request-context.service';
import {
  BulkProductUploadDto,
  BulkUploadSessionDto,
  BulkValidationResultDto,
  BulkUploadResultDto,
  BulkUploadTemplateDto,
} from './dto';
import { ApiOperation } from '@nestjs/swagger';
import { AgentImportGuard } from '../imports/vex/agent-import.guard';

@Controller('store/products/bulk')
@UseGuards(PermissionsGuard)
export class ProductsBulkController {
  private readonly logger = new Logger(ProductsBulkController.name);

  constructor(
    private readonly productsBulkService: ProductsBulkService,
    private readonly responseService: ResponseService,
    private readonly bulkUploadLogs: BulkUploadLogsService,
    // @Optional: los specs existentes del controlador no proveen estos dos.
    @Optional() private readonly bulkJobs?: BulkUploadJobsService,
    @Optional() private readonly jobHandler?: ProductsBulkJobHandler,
  ) {}

  /**
   * Carga masiva desde JSON directo
   */
  @ApiOperation({
    summary:
      'Cargar productos en lote desde una lista ya validada',
  })
  @Post('upload')
  @AgentImportGuard('file', { context: 'products' })
  @Permissions('store:products:create')
  async uploadProducts(
    @Body() bulkUploadDto: BulkProductUploadDto,
    @Req() req: AuthenticatedRequest,
  ) {
    // Sin try/catch a propósito: `responseService.error()` RETORNA el sobre en
    // vez de lanzarlo y este handler no declara `@HttpCode`, así que un fallo
    // salía con HTTP 201 CREATED y `success: false` — el frontend celebraba una
    // carga que nunca ocurrió. La excepción tiene que llegar al filtro global.
    const result = await this.productsBulkService.uploadProducts(
      bulkUploadDto,
      req.user,
    );

    if (result.failed > 0) {
      return this.responseService.created(
        result,
        'Carga masiva completada con algunos errores',
      );
    }

    return this.responseService.created(
      result,
      'Carga masiva completada exitosamente',
    );
  }

  /**
   * Descarga la plantilla en formato Excel (.xlsx)
   */
  @ApiOperation({
    summary:
      'Descargar la plantilla de Excel para cargar productos en lote',
  })
  @Get('template/download')
  @Permissions('store:products:bulk:template') // Asumiendo que existe este permiso, o store:products:create
  async downloadTemplate(
    @Query('type') type: 'products' | 'services' = 'products',
    @Res() res: Response,
  ) {
    try {
      const buffer = await this.productsBulkService.generateExcelTemplate(type);
      const filenameType = type === 'services' ? 'servicios' : 'productos';

      const filename = `plantilla_${filenameType}_${new Date().toISOString().split('T')[0]}.xlsx`;

      res.set({
        'Content-Type':
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': buffer.length,
      });

      res.end(buffer);
    } catch (error) {
      res.status(500).json({
        success: false,
        error: { message: error.message },
      });
    }
  }

  /**
   * Descarga un XLSX con los productos actuales de la tienda, en el mismo
   * formato de la plantilla de Carga Masiva + 3 columnas informativas.
   * Pensado para auditoría rápida y para que el cliente edite y re-cargue.
   */
  @ApiOperation({
    summary:
      'Exportar los productos actuales a Excel, con el mismo formato que la plantilla de carga',
  })
  @Get('export')
  @Permissions('store:products:read')
  async exportCurrentProducts(@Res() res: Response) {
    try {
      const buffer =
        await this.productsBulkService.exportCurrentProductsAsTemplate();
      const filename = `productos_actuales_${new Date().toISOString().split('T')[0]}.xlsx`;

      res.set({
        'Content-Type':
          'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': buffer.length,
      });

      res.end(buffer);
    } catch (error) {
      res.status(500).json({
        success: false,
        error: { message: error.message },
      });
    }
  }

  /**
   * Carga masiva desde archivo Excel/CSV
   */
  @ApiOperation({
    summary:
      'Cargar productos en lote subiendo el archivo de la plantilla',
  })
  @Post('upload/file')
  @AgentImportGuard('file', { context: 'products' })
  @Permissions('store:products:create')
  @UseInterceptors(FileInterceptor('file'))
  async uploadProductsFromFile(
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: 20 * 1024 * 1024 }), // 20MB
        ],
      }),
    )
    file: any,
    @Req() req: AuthenticatedRequest,
  ) {
    // Sin try/catch, por la misma razón que `upload`: el sobre de error salía con
    // HTTP 201 y `success: false`.
    // La librería XLSX lee tanto .xlsx como CSV desde el buffer; el tipo de
    // archivo ya lo acota `ParseFilePipe`.
    const products: any[] = this.productsBulkService.parseFile(file.buffer);

    const validationResult =
      await this.productsBulkService.validateBulkProducts(products, req.user);

    if (!validationResult.isValid) {
      return this.responseService.success(
        validationResult,
        'Se encontraron errores en el archivo',
      );
    }

    const uploadResult: BulkUploadResultDto =
      await this.productsBulkService.uploadProducts(
        { products: validationResult.validProducts },
        req.user,
      );
    // QUI-1004 — una fila en el registro de cargas masivas de la tienda.
    const fileInfo = await this.bulkUploadLogs.describeFile(
      'products',
      file.buffer,
      file.originalname,
    );
    await this.bulkUploadLogs.trackUpload('products', fileInfo, uploadResult);

    if (uploadResult.failed > 0) {
      return this.responseService.created(
        uploadResult,
        'Archivo procesado con algunos errores',
      );
    }

    return this.responseService.created(
      uploadResult,
      'Archivo procesado exitosamente',
    );
  }

  /**
   * Analiza archivo Excel/CSV sin procesar (dry-run)
   */
  @ApiOperation({
    summary:
      'Revisar el archivo de carga masiva y devolver fila por fila qué está bien y qué falla, sin crear nada todavía',
  })
  @Post('analyze')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @Permissions('store:products:create')
  @UseInterceptors(FileInterceptor('file'))
  async analyzeProducts(
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: 20 * 1024 * 1024 }), // 20MB
        ],
      }),
    )
    file: any,
  ) {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    if (!storeId) {
      throw new BadRequestException('No se pudo determinar la tienda actual');
    }

    const result = await this.productsBulkService.analyzeProducts(
      file.buffer,
      storeId,
    );
    // QUI-1004 — huella del archivo y aviso si esta tienda ya lo cargó.
    const fileInfo = await this.bulkUploadLogs.describeFile(
      'products',
      file.buffer,
      file.originalname,
    );

    return this.responseService.success(
      { ...result, ...fileInfo },
      'Análisis completado',
    );
  }

  /**
   * Procesa carga masiva desde sesión de análisis
   */
  @ApiOperation({
    summary:
      'Aplicar la carga masiva que ya fue revisada en una sesión de análisis',
  })
  @Post('upload-session')
  @AgentImportGuard('file', { context: 'products' })
  @Permissions('store:products:create')
  async uploadFromSession(
    @Body() body: BulkUploadSessionDto,
    @Req() req: AuthenticatedRequest,
  ) {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    if (!storeId) {
      throw new BadRequestException('No se pudo determinar la tienda actual');
    }
    if (!body.session_id) {
      throw new BadRequestException('session_id es requerido');
    }

    try {
      const result = await this.productsBulkService.uploadProductsFromSession(
        body.session_id,
        storeId,
        req.user,
        { offset: body.offset, limit: body.limit },
        { initialLoadAck: body.initial_load_ack === true },
      );
      await this.bulkUploadLogs.trackSessionPage(
        'products',
        body.session_id,
        body,
        result,
      );

      if (result.failed > 0) {
        return this.responseService.created(
          result,
          'Carga masiva completada con algunos errores',
        );
      }

      return this.responseService.created(
        result,
        'Carga masiva completada exitosamente',
      );
    } catch (error) {
      this.logger.error(
        `Bulk upload session failed (session_id=${body.session_id}): ${error?.message || error}`,
        error?.stack,
      );

      // Dejar pasar excepciones HTTP conocidas (respetan su httpStatus y mapeo)
      if (error instanceof VendixHttpException) throw error;
      if (error instanceof BadRequestException) throw error;

      // Fallback: mensaje real del error si está disponible, truncado
      const rawMsg =
        typeof error?.message === 'string'
          ? error.message
          : 'Error en carga masiva';
      const truncated =
        rawMsg.length > 200 ? rawMsg.slice(0, 200) + '...' : rawMsg;

      throw new VendixHttpException(
        ErrorCodes.BULK_PROD_UPLOAD_FAILED,
        truncated,
      );
    }
  }

  /**
   * Cancela sesión de análisis
   */
  @ApiOperation({
    summary:
      'Descartar una sesión de carga masiva sin aplicarla',
  })
  @Delete('session/:id')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @Permissions('store:products:create')
  async cancelSession(@Param('id') sessionId: string) {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;
    if (!storeId) {
      throw new BadRequestException('No se pudo determinar la tienda actual');
    }

    await this.productsBulkService.cancelSession(sessionId, storeId);

    return this.responseService.success(null, 'Sesión cancelada');
  }

  /**
   * QUI-1009 — encola la carga de una sesión analizada como trabajo durable.
   * Responde 202 con la vista del trabajo; el progreso se consulta en
   * `GET store/bulk-uploads/jobs/:id`.
   */
  @ApiOperation({ summary: 'Encolar la carga masiva de productos (durable)' })
  @Post('jobs')
  @AgentImportGuard('file', { context: 'products' })
  @HttpCode(202)
  @Permissions('store:products:create')
  async enqueueUploadJob(
    @Body() body: BulkProductsJobDto,
    @Req() req: AuthenticatedRequest,
  ) {
    await this.jobHandler!.assertSessionExists(body.session_id);
    const view = await this.bulkJobs!.enqueue({
      upload_type: 'products',
      file_name: body.file_name,
      file_hash: body.file_hash,
      params: {
        session_id: body.session_id,
        initial_load_ack: body.initial_load_ack === true,
      },
      user: snapshotBulkJobUser(req.user),
    });
    return this.responseService.success(view, 'Carga encolada');
  }
}
