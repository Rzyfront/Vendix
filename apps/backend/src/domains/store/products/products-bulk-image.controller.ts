import {
  Controller,
  Post,
  Get,
  Delete,
  Body,
  Param,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  ParseFilePipe,
  MaxFileSizeValidator,
  Query,
  Res,
  BadRequestException,
} from '@nestjs/common';
import { Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { ProductsBulkImageService } from './products-bulk-image.service';
import { BulkUploadLogsService } from '../bulk-uploads/bulk-upload-logs.service';
import { BulkImageAnalyzeDto, BulkImageUploadSessionDto } from './dto/bulk-image-upload.dto';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { RequestContextService } from '@common/context/request-context.service';
import { ApiOperation } from '@nestjs/swagger';
import { AgentImportGuard } from '../imports/vex/agent-import.guard';

@Controller('store/products/bulk-images')
@UseGuards(PermissionsGuard)
export class ProductsBulkImageController {
  constructor(
    private readonly bulkImageService: ProductsBulkImageService,
    private readonly responseService: ResponseService,
    private readonly bulkUploadLogs: BulkUploadLogsService,
  ) {}

  /**
   * Download ZIP template (example or store-specific SKUs)
   */
  @ApiOperation({
    summary:
      'Descargar la plantilla para cargar imágenes de productos en lote',
  })
  @Get('template/download')
  @Permissions('store:products:create')
  async downloadTemplate(
    @Query('type') type: 'example' | 'store-skus' = 'example',
    @Res() res: Response,
  ) {
    try {
      let buffer: Buffer;
      let filename: string;

      if (type === 'store-skus') {
        const context = RequestContextService.getContext();
        const storeId = context?.store_id;
        if (!storeId) {
          throw new BadRequestException('Store context not found');
        }
        buffer = await this.bulkImageService.generateStoreSkuTemplate(storeId);
        filename = `plantilla_imagenes_skus_${new Date().toISOString().split('T')[0]}.zip`;
      } else {
        buffer = await this.bulkImageService.generateExampleTemplate();
        filename = `plantilla_imagenes_ejemplo.zip`;
      }

      res.set({
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Content-Length': buffer.length,
      });

      res.end(buffer);
    } catch (error) {
      res.status(error.status || 500).json({
        success: false,
        error: { message: error.message },
      });
    }
  }

  /**
   * Upload ZIP for analysis (dry-run before actual upload)
   */
  @ApiOperation({
    summary:
      'Revisar el archivo de imágenes y devolver a qué producto quedaría asociada cada una, sin subir nada todavía',
  })
  @Post('analyze')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @Permissions('store:products:create')
  @UseInterceptors(FileInterceptor('file'))
  async analyzeImages(
    @UploadedFile(
      new ParseFilePipe({
        validators: [new MaxFileSizeValidator({ maxSize: 100 * 1024 * 1024 })],
      }),
    )
    file: any,
    @Body() body: BulkImageAnalyzeDto,
  ) {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;

    if (!storeId) {
      throw new BadRequestException('Store context not found');
    }

    const result = await this.bulkImageService.analyzeImageZip(
      file.buffer,
      storeId,
    );
    // QUI-1004 — huella del ZIP y aviso si esta tienda ya lo cargó.
    const fileInfo = await this.bulkUploadLogs.describeFile(
      'product_images',
      file.buffer,
      file.originalname,
      body?.source_hash,
    );

    return this.responseService.success(
      { ...result, ...fileInfo },
      'Análisis completado',
    );
  }

  /**
   * Process images from a previously analyzed session
   */
  @ApiOperation({
    summary:
      'Aplicar la carga masiva de imágenes ya revisada en una sesión de análisis',
  })
  @Post('upload-session')
  @AgentImportGuard('file', { reason: 'unsupported', context: 'product_images_zip' })
  @Permissions('store:products:create')
  async uploadFromSession(@Body() body: BulkImageUploadSessionDto) {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;

    if (!storeId) {
      throw new BadRequestException('Store context not found');
    }

    if (!body.session_id) {
      throw new BadRequestException('session_id is required');
    }

    const result = await this.bulkImageService.processImageZipFromSession(
      body.session_id,
      storeId,
      body.limit ? { offset: body.offset ?? 0, limit: body.limit } : undefined,
    );
    // Una parte repetida ya se sumó al historial de cargas.
    if (!result.already_processed) {
      await this.bulkUploadLogs.trackSessionPage(
        'product_images',
        body.session_id,
        body,
        { ...result, total: result.total_skus },
      );
    }

    if (result.failed > 0) {
      return this.responseService.created(
        result,
        'Carga de imágenes completada con algunos errores',
      );
    }

    return this.responseService.created(
      result,
      'Carga de imágenes completada exitosamente',
    );
  }

  /**
   * Cancel an analysis session
   */
  @ApiOperation({
    summary:
      'Descartar una sesión de carga masiva de imágenes sin aplicarla',
  })
  @Delete('session/:id')
  @AgentImportGuard('pass', { reason: 'reads_only' })
  @Permissions('store:products:create')
  async cancelSession(@Param('id') sessionId: string) {
    const context = RequestContextService.getContext();
    const storeId = context?.store_id;

    if (!storeId) {
      throw new BadRequestException('Store context not found');
    }

    await this.bulkImageService.cancelSession(sessionId, storeId);
    return this.responseService.success(null, 'Sesión cancelada');
  }

  /**
   * Upload a ZIP file with product images organized by SKU folders
   */
  @ApiOperation({
    summary:
      'Subir imágenes de productos en lote',
  })
  @Post('upload')
  @AgentImportGuard('file', { reason: 'unsupported', context: 'product_images_zip' })
  @Permissions('store:products:create')
  @UseInterceptors(FileInterceptor('file'))
  async uploadImages(
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: 100 * 1024 * 1024 }), // 100MB
        ],
      }),
    )
    file: any,
  ) {
    try {
      const context = RequestContextService.getContext();
      const storeId = context?.store_id;

      if (!storeId) {
        throw new BadRequestException('Store context not found');
      }

      const result = await this.bulkImageService.processImageZip(
        file.buffer,
        storeId,
      );

      if (result.failed > 0) {
        return this.responseService.created(
          result,
          'Carga de imágenes completada con algunos errores',
        );
      }

      return this.responseService.created(
        result,
        'Carga de imágenes completada exitosamente',
      );
    } catch (error) {
      if (error instanceof BadRequestException) {
        throw error;
      }
      return this.responseService.error(
        error.message,
        error.message,
        error.status || 400,
      );
    }
  }
}
