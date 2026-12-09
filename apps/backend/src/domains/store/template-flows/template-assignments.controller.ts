import { Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { VendixHttpException } from '../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../common/errors/error-codes';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { findCustomerFlowByTemplateScope } from '../notifications/flows/notification-flow-catalog';
import { TemplateAssignmentsService } from './template-assignments.service';
import { TEMPLATES_PERMISSIONS } from '../templates/templates-permissions.constant';
import {
  QueryTemplateAssignmentsDto,
  UpsertTemplateAssignmentDto,
} from './template-assignments.dto';

/**
 * QUI-1131 · Template + "send this message" switch of a business flow
 * (product, order event, campaign, workflow node), per channel. Used by the
 * shared `<app-template-assignment>` component.
 */
@Controller('store/template-assignments')
@UseGuards(PermissionsGuard)
export class TemplateAssignmentsController {
  constructor(
    private readonly assignments: TemplateAssignmentsService,
    private readonly responseService: ResponseService,
  ) {}

  // The module permissions (QUI-1199 D3) go in OR with the old ones of each
  // channel: «Marcar como predeterminada» in Configuración → Plantillas uses
  // this endpoint, and a role set up only with «Ver/Gestionar plantillas» must
  // be able to use it. The module permission is only derived for roles that
  // already held every channel, so nobody gains a channel.
  @Get()
  @Permissions(
    'store:email_templates:read',
    'store:social_sales:read',
    'store:crm_campaigns:send',
    TEMPLATES_PERMISSIONS.READ,
  )
  async list(@Query() query: QueryTemplateAssignmentsDto) {
    return this.responseService.success(await this.assignments.list(query));
  }

  @Put()
  @Permissions('store:email_templates:write', 'store:social_sales:manage', TEMPLATES_PERMISSIONS.MANAGE)
  async upsert(@Body() dto: UpsertTemplateAssignmentDto) {
    // A campaign's template and switch are saved with the campaign itself
    // (`POST /store/crm/campaigns`), and are fixed once it is sent: changing
    // them here could turn a queued templated email into plain text.
    if (dto.scope === 'campaign') {
      throw new VendixHttpException(
        ErrorCodes.TEMPLATE_ASSIGNMENT_INVALID,
        'La plantilla de una campaña se elige al crear la campaña.',
      );
    }
    // QUI-1196: the template of a notice flow is chosen in Configuración
    // → Notificaciones, which checks the number, the approval and the
    // variables (S1.8) under `store:settings:update`. Saved here it would skip
    // those rules. Product templates stay in each product sheet.
    const flow = findCustomerFlowByTemplateScope(dto.scope, String(dto.scope_ref ?? '').trim());
    if (dto.scope === 'notification_flow' || flow?.template_source === 'flow') {
      throw new VendixHttpException(
        ErrorCodes.TEMPLATE_ASSIGNMENT_INVALID,
        'La plantilla de este aviso se elige en Configuración, Notificaciones.',
      );
    }
    return this.responseService.success(
      await this.assignments.upsert(dto),
      'Configuración de plantilla guardada',
    );
  }
}
