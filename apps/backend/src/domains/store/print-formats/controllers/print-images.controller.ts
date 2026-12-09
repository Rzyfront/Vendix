import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { TEMPLATES_PERMISSIONS } from '../../templates/templates-permissions.constant';
import { PrintImagesService } from '../services/print-images.service';
import { ListPrintImagesQueryDto, UpdatePrintImageDto } from '../dto/print-image.dto';
import { PRINT_IMAGE_MAX_BYTES } from '../lib/print-image';

/** Same permissions as reading or saving a print format (QUI-1199 D3). */
const READ_PERMISSIONS = [
  'store:settings:read',
  'store:settings:update',
  TEMPLATES_PERMISSIONS.READ,
  TEMPLATES_PERMISSIONS.MANAGE,
] as const;
const MANAGE_PERMISSIONS = ['store:settings:update', TEMPLATES_PERMISSIONS.MANAGE] as const;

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
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      // Memory guard only: between 5 MB and this ceiling the service answers
      // with the readable `PRINT_IMAGE_TOO_LARGE_001`.
      limits: { fileSize: PRINT_IMAGE_MAX_BYTES * 2, files: 1 },
    }),
  )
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
