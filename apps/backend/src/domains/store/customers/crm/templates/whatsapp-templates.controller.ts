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
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { WhatsappTemplatesService } from './whatsapp-templates.service';
import {
  SaveWhatsappTemplateDto,
  UploadWhatsappTemplateMediaDto,
  WhatsappTemplatesQueryDto,
} from './dto/whatsapp-templates.dto';
import { WA_TEMPLATE_MEDIA_RULES } from './whatsapp-templates';

/** Largest file Meta admits in a header (a PDF document). */
const MAX_MEDIA_BYTES = WA_TEMPLATE_MEDIA_RULES.DOCUMENT.max_bytes;

/**
 * WhatsApp message templates (QUI-1132). Reads need `store:social_sales:read`
 * (the list/detail also admit `store:crm_campaigns:send`: the guard is any-of,
 * and the campaign picker lists approved templates); writes need
 * `store:social_sales:manage`.
 */
@Controller('store/customers/crm/whatsapp-templates')
@UseGuards(PermissionsGuard)
export class WhatsappTemplatesController {
  constructor(
    private readonly service: WhatsappTemplatesService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('store:social_sales:read', 'store:crm_campaigns:send')
  async list(@Query() query: WhatsappTemplatesQueryDto) {
    return this.response.success(await this.service.list(query));
  }

  @Post('sync')
  @Permissions('store:social_sales:manage')
  async sync() {
    return this.response.success(
      await this.service.sync(),
      'Plantillas sincronizadas',
    );
  }

  /** Media header file: stored by Vendix and uploaded to Meta for review. */
  @Post('media')
  @Permissions('store:social_sales:manage')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_MEDIA_BYTES } }))
  async uploadMedia(
    @Body() dto: UploadWhatsappTemplateMediaDto,
    @UploadedFile() file: Express.Multer.File | undefined,
  ) {
    return this.response.success(
      await this.service.uploadMedia(file, dto.format),
      'Archivo subido',
    );
  }

  @Get(':id')
  @Permissions('store:social_sales:read', 'store:crm_campaigns:send')
  async get(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.get(id));
  }

  @Post()
  @Permissions('store:social_sales:manage')
  async create(@Body() dto: SaveWhatsappTemplateDto) {
    return this.response.success(
      await this.service.create(dto),
      'Plantilla creada',
    );
  }

  @Patch(':id')
  @Permissions('store:social_sales:manage')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SaveWhatsappTemplateDto,
  ) {
    return this.response.success(
      await this.service.update(id, dto),
      'Plantilla actualizada',
    );
  }

  @Post(':id/duplicate')
  @Permissions('store:social_sales:manage')
  async duplicate(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(
      await this.service.duplicate(id),
      'Plantilla duplicada',
    );
  }

  @Post(':id/submit')
  @Permissions('store:social_sales:manage')
  async submit(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(
      await this.service.submit(id),
      'Plantilla enviada a Meta',
    );
  }

  @Delete(':id')
  @Permissions('store:social_sales:manage')
  async remove(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(
      await this.service.remove(id),
      'Plantilla eliminada',
    );
  }
}
