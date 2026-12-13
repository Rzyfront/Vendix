import { Body, Controller, Get, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { NotificationFlowsService } from './notification-flows.service';
import {
  AssignNotificationFlowWhatsappVariablesDto,
  BulkUpdateNotificationFlowsDto,
  QueryNotificationFlowsDto,
  TestNotificationFlowDto,
  UpdateNotificationFlowDto,
} from './dto';

/**
 * QUI-1196 · Configuración → General → Notificaciones (S7.1): the flows of
 * the store in context, by audience. Reading needs `store:settings:read`;
 * every change and the test need `store:settings:update`, like the rest of
 * the store settings. Assigning the variables of a WhatsApp template also
 * needs `store:social_sales:manage`, checked by the service (the guard
 * accepts any of the listed permissions, not all of them).
 */
@Controller('store/notification-flows')
@UseGuards(PermissionsGuard)
export class NotificationFlowsController {
  constructor(
    private readonly flows: NotificationFlowsService,
    private readonly response_service: ResponseService,
  ) {}

  @Get()
  @Permissions('store:settings:read')
  async list(@Query() query: QueryNotificationFlowsDto) {
    return this.response_service.success(await this.flows.list(query.audience));
  }

  @Post('bulk')
  @Permissions('store:settings:update')
  async bulk(@Body() dto: BulkUpdateNotificationFlowsDto) {
    return this.response_service.success(await this.flows.bulk(dto), 'Grupo de avisos actualizado');
  }

  @Get(':flow_key/default-email-preview')
  @Permissions('store:settings:read')
  async defaultEmailPreview(@Param('flow_key') flow_key: string) {
    return this.response_service.success(await this.flows.defaultEmailPreview(flow_key));
  }

  @Patch(':flow_key')
  @Permissions('store:settings:update')
  async update(@Param('flow_key') flow_key: string, @Body() dto: UpdateNotificationFlowDto) {
    return this.response_service.success(await this.flows.update(flow_key, dto), 'Aviso actualizado');
  }

  @Patch(':flow_key/whatsapp-variables')
  @Permissions('store:settings:update')
  async assignWhatsappVariables(
    @Param('flow_key') flow_key: string,
    @Body() dto: AssignNotificationFlowWhatsappVariablesDto,
  ) {
    return this.response_service.success(
      await this.flows.assignWhatsappVariables(flow_key, dto),
      'Variables de WhatsApp asignadas',
    );
  }

  @Post(':flow_key/test')
  @Permissions('store:settings:update')
  async test(@Param('flow_key') flow_key: string, @Body() dto: TestNotificationFlowDto) {
    return this.response_service.success(await this.flows.test(flow_key, dto));
  }
}
