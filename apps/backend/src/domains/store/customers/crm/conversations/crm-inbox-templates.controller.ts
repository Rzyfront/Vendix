import { Controller, Get, Param, ParseIntPipe, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { CrmInboxTemplatesService } from './crm-inbox-templates.service';

/**
 * QUI-1337 · GET /store/customers/crm/conversations/:id/templates
 *
 * Same permission as answering in the inbox: choosing an approved template
 * never needs the permissions of the Plantillas module.
 */
@Controller('store/customers/crm/conversations')
@UseGuards(PermissionsGuard)
export class CrmInboxTemplatesController {
  constructor(
    private readonly service: CrmInboxTemplatesService,
    private readonly response: ResponseService,
  ) {}

  @Get(':id/templates')
  @Permissions('store:crm_inbox:manage')
  async list(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.list(id));
  }
}
