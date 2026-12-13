import {
  Body,
  CallHandler,
  Controller,
  Delete,
  ExecutionContext,
  Get,
  Injectable,
  NestInterceptor,
  Param,
  ParseIntPipe,
  Patch,
  PayloadTooLargeException,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Observable } from 'rxjs';
import { memoryStorage } from 'multer';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { TEMPLATES_PERMISSIONS } from '../../templates/templates-permissions.constant';
import { PrintImagesService } from '../services/print-images.service';
import { ListPrintImagesQueryDto, UpdatePrintImageDto } from '../dto/print-image.dto';
import { PRINT_IMAGE_MAX_BYTES } from '../lib/print-image';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';

/** Same permissions as reading or saving a print format (QUI-1199 D3). */
const READ_PERMISSIONS = [
  'store:settings:read',
  'store:settings:update',
  TEMPLATES_PERMISSIONS.READ,
  TEMPLATES_PERMISSIONS.MANAGE,
] as const;
const MANAGE_PERMISSIONS = ['store:settings:update', TEMPLATES_PERMISSIONS.MANAGE] as const;

/** Multer reading the single `file` field in memory, at most the product limit (5 MB). */
const PrintImageFileInterceptor = FileInterceptor('file', {
  storage: memoryStorage(),
  limits: { fileSize: PRINT_IMAGE_MAX_BYTES, files: 1 },
});

/**
 * QUI-1200 (D20, r2 N6) — the upload stops reading at the product limit
 * (5 MB), and Multer's «File too large» (English, generic 413) becomes the
 * same readable `PRINT_IMAGE_TOO_LARGE_001` the service answers, so every
 * file over 5 MB gets one message whatever its size.
 */
@Injectable()
export class PrintImageUploadInterceptor implements NestInterceptor {
  private readonly multer = new PrintImageFileInterceptor();

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    try {
      return await this.multer.intercept(context, next);
    } catch (error) {
      if (error instanceof PayloadTooLargeException) {
        throw new VendixHttpException(ErrorCodes.PRINT_IMAGE_TOO_LARGE_001);
      }
      throw error;
    }
  }
}

/**
 * QUI-1200 (S4) — images of the print formats, from the format editor.
 *
 * The store gallery (`store_app_media`) behind its own route, because the Apps
 * routes demand `store:apps:*`, which a templates administrator may not hold.
 * One file per request; the service validates type, signature and size.
 */
@Controller('store/templates/print/images')
@UseGuards(PermissionsGuard)
export class PrintImagesController {
  constructor(
    private readonly images: PrintImagesService,
    private readonly responseService: ResponseService,
  ) {}

  @Permissions(...READ_PERMISSIONS)
  @Get()
  async list(@Query() query: ListPrintImagesQueryDto) {
    const result = await this.images.list(query);
    return this.responseService.success(result);
  }

  @Permissions(...MANAGE_PERMISSIONS)
  @Post()
  @UseInterceptors(PrintImageUploadInterceptor)
  async upload(@UploadedFile() file?: Express.Multer.File) {
    const saved = await this.images.upload(file);
    return this.responseService.created(saved, 'Imagen subida');
  }

  @Permissions(...MANAGE_PERMISSIONS)
  @Patch(':id')
  async updateAlt(@Param('id', ParseIntPipe) id: number, @Body() body: UpdatePrintImageDto) {
    const saved = await this.images.updateAlt(id, body.alt || null);
    return this.responseService.success(saved, 'Texto alternativo actualizado');
  }

  @Permissions(...MANAGE_PERMISSIONS)
  @Delete(':id')
  async remove(@Param('id', ParseIntPipe) id: number) {
    const result = await this.images.remove(id);
    return this.responseService.success(result, 'Imagen eliminada');
  }
}
