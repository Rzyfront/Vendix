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
import { CrmQuickRepliesService } from './crm-quick-replies.service';
import {
  CreateCrmQuickReplyDto,
  RenderCrmQuickReplyDto,
  UpdateCrmQuickReplyDto,
} from './dto/crm-quick-replies.dto';

/**
 * QUI-1218 · Quick replies of the inbox. Same permissions as the inbox:
 * whoever reads it lists and uses them, whoever answers manages them.
 */
@Controller('store/customers/crm/quick-replies')
@UseGuards(PermissionsGuard)
export class CrmQuickRepliesController {
  constructor(
    private readonly service: CrmQuickRepliesService,
    private readonly response: ResponseService,
  ) {}

  /** `?active=true`: only the ones the composer offers. */
  @Get()
  @Permissions('store:crm_inbox:read')
  async list(@Query('active') active?: string) {
    return this.response.success(await this.service.list(active === 'true'));
  }

  @Get('variables')
  @Permissions('store:crm_inbox:read')
  variables() {
    return this.response.success(this.service.variables());
  }

  @Post()
  @Permissions('store:crm_inbox:manage')
  async create(@Body() dto: CreateCrmQuickReplyDto) {
    return this.response.success(
      await this.service.create(dto),
      'Respuesta rápida creada',
    );
  }

  @Post(':id/render')
  @Permissions('store:crm_inbox:read')
  async render(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RenderCrmQuickReplyDto,
  ) {
    return this.response.success(
      await this.service.render(id, dto.conversation_id),
    );
  }

  @Patch(':id')
  @Permissions('store:crm_inbox:manage')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateCrmQuickReplyDto,
  ) {
    return this.response.success(
      await this.service.update(id, dto),
      'Respuesta rápida actualizada',
    );
  }

  @Delete(':id')
  @Permissions('store:crm_inbox:manage')
  async remove(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(
      await this.service.remove(id),
      'Respuesta rápida eliminada',
    );
  }
}
