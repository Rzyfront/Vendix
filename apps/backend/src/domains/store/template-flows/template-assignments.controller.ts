import { Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { TemplateAssignmentsService } from './template-assignments.service';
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

  @Get()
  @Permissions('store:email_templates:read', 'store:social_sales:read', 'store:crm_campaigns:send')
  async list(@Query() query: QueryTemplateAssignmentsDto) {
    return this.responseService.success(await this.assignments.list(query));
  }

  @Put()
  @Permissions('store:email_templates:write', 'store:social_sales:manage')
  async upsert(@Body() dto: UpsertTemplateAssignmentDto) {
    return this.responseService.success(
      await this.assignments.upsert(dto),
      'Configuración de plantilla guardada',
    );
  }
}
