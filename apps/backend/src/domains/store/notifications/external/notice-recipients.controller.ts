import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import {
  CreateNoticeRecipientDto,
  QueryNoticeRecipientsDto,
  UpdateNoticeRecipientDto,
} from './dto/notice-recipients.dto';
import { NoticeRecipientsService } from './notice-recipients.service';

/** QUI-1379 · A quién le llega un aviso, además de la campana. Mismos permisos que los avisos. */
@Controller('store/notification-recipients')
@UseGuards(PermissionsGuard)
export class NoticeRecipientsController {
  constructor(
    private readonly recipients: NoticeRecipientsService,
    private readonly response_service: ResponseService,
  ) {}

  @Get()
  @Permissions('store:settings:read')
  async list(@Query() query: QueryNoticeRecipientsDto) {
    return this.response_service.success(await this.recipients.list(query.flow_key));
  }

  @Post()
  @Permissions('store:settings:update')
  async create(@Body() dto: CreateNoticeRecipientDto) {
    return this.response_service.created(await this.recipients.create(dto), 'Destinatario agregado');
  }

  @Post('whatsapp-templates')
  @HttpCode(200)
  @Permissions('store:settings:update')
  async prepareWhatsapp(@Body() dto: QueryNoticeRecipientsDto) {
    return this.response_service.success(await this.recipients.prepareWhatsapp(dto.flow_key));
  }

  @Patch(':id')
  @Permissions('store:settings:update')
  async update(@Param('id', ParseIntPipe) id: number, @Body() dto: UpdateNoticeRecipientDto) {
    return this.response_service.success(
      await this.recipients.updateFilters(id, dto.filters),
      'Destinatario actualizado',
    );
  }

  @Delete(':id')
  @Permissions('store:settings:update')
  async remove(@Param('id', ParseIntPipe) id: number) {
    await this.recipients.remove(id);
    return this.response_service.success(null, 'Destinatario quitado');
  }

  @Post(':id/confirmation')
  @HttpCode(200)
  @Permissions('store:settings:update')
  async resendConfirmation(@Param('id', ParseIntPipe) id: number) {
    return this.response_service.success(await this.recipients.resendConfirmation(id));
  }

  @Post(':id/test')
  @HttpCode(200)
  @Permissions('store:settings:update')
  async test(@Param('id', ParseIntPipe) id: number) {
    return this.response_service.success(await this.recipients.test(id));
  }
}
