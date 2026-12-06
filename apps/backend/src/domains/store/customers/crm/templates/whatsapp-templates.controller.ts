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
  UseGuards,
} from '@nestjs/common';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { WhatsappTemplatesService } from './whatsapp-templates.service';
import {
  SaveWhatsappTemplateDto,
  WhatsappTemplatesQueryDto,
} from './dto/whatsapp-templates.dto';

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
