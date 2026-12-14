import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { CustomerCrmService } from './customer-crm.service';
import { CustomerCrmOutreachService } from './customer-crm-outreach.service';
import { CrmSegmentMembersService } from '../segments/crm-segment-members.service';
import { CrmSegmentChangeOriginDto } from '../segments/dto/crm-segments.dto';
import {
  CreateCrmCustomerNoteDto,
  CrmNotesQueryDto,
  CustomerCrmTimelineQueryDto,
  OpenCustomerConversationDto,
  SendCustomerTemplateEmailDto,
  SetCustomerTagsDto,
  UpdateCrmCustomerNoteDto,
  UpdateCustomerCrmProfileDto,
} from './dto/customer-crm.dto';

/**
 * Customer 360 (PLAN-CRM §4.4).
 *
 *   GET   /store/customers/:customerId/crm/profile
 *   PATCH /store/customers/:customerId/crm/profile       owner needs crm_inbox:assign
 *   GET   /store/customers/:customerId/crm/timeline      ?types&before&limit
 *   PUT   /store/customers/:customerId/crm/tags          replaces the set
 *   GET   /store/customers/:customerId/crm/segments      segments and tags
 *   PUT   /store/customers/:customerId/crm/segments/:id  adds by hand
 *   DELETE /store/customers/:customerId/crm/segments/:id removes the manual row
 *     (both accept `?source=pipeline&opportunity_id=` or `?source=task&task_id=`
 *     so the customer history shows where the change came from, QUI-1135)
 *   GET   /store/customers/:customerId/crm/notes
 *   POST  /store/customers/:customerId/crm/notes
 *   PATCH /store/customers/:customerId/crm/notes/:noteId author or see-all
 *   POST  /store/customers/:customerId/crm/conversations  opens/reuses the
 *     WhatsApp chat of the customer (QUI-1219, crm_inbox:manage)
 *   POST  /store/customers/:customerId/crm/email          sends a library email
 *     template to the customer (QUI-1219, crm_inbox:manage)
 */
@Controller('store/customers/:customerId/crm')
@UseGuards(PermissionsGuard)
export class CustomerCrmController {
  constructor(
    private readonly service: CustomerCrmService,
    private readonly members: CrmSegmentMembersService,
    private readonly outreach: CustomerCrmOutreachService,
    private readonly response: ResponseService,
  ) {}

  @Post('conversations')
  @Permissions('store:crm_inbox:manage')
  async openConversation(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Body() _dto: OpenCustomerConversationDto,
  ) {
    return this.response.success(await this.outreach.openWhatsapp(customerId));
  }

  @Post('email')
  @Permissions('store:crm_inbox:manage')
  async sendEmail(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Body() dto: SendCustomerTemplateEmailDto,
  ) {
    return this.response.success(
      await this.outreach.sendTemplateEmail(customerId, dto.email_template_id),
      'Correo enviado',
    );
  }

  @Get('profile')
  @Permissions('store:customers:read')
  async profile(@Param('customerId', ParseIntPipe) customerId: number) {
    return this.response.success(await this.service.getProfile(customerId));
  }

  @Patch('profile')
  @Permissions('store:customers:update')
  async updateProfile(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Body() dto: UpdateCustomerCrmProfileDto,
  ) {
    return this.response.success(
      await this.service.updateProfile(customerId, dto),
      'Perfil CRM actualizado',
    );
  }

  @Get('consents/history')
  @Permissions('store:customers:read')
  async consentHistory(@Param('customerId', ParseIntPipe) customerId: number) {
    return this.response.success(await this.service.consentHistory(customerId));
  }

  @Get('timeline')
  @Permissions('store:customers:read')
  async timeline(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Query() query: CustomerCrmTimelineQueryDto,
  ) {
    return this.response.success(
      await this.service.timeline(customerId, query),
    );
  }

  @Put('tags')
  @Permissions('store:customers:update')
  async setTags(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Body() dto: SetCustomerTagsDto,
  ) {
    return this.response.success(
      await this.service.setTags(customerId, dto.tag_ids),
      'Etiquetas actualizadas',
    );
  }

  @Get('segments')
  @Permissions('store:customers:read')
  async segments(@Param('customerId', ParseIntPipe) customerId: number) {
    return this.response.success(await this.members.ofCustomer(customerId));
  }

  @Put('segments/:segmentId')
  @Permissions('store:customers:update')
  async addSegment(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Param('segmentId', ParseIntPipe) segmentId: number,
    @Query() origin: CrmSegmentChangeOriginDto,
  ) {
    return this.response.success(
      await this.members.add(
        customerId,
        segmentId,
        await this.members.resolveOrigin(customerId, origin),
      ),
      'Cliente agregado al segmento',
    );
  }

  @Delete('segments/:segmentId')
  @Permissions('store:customers:update')
  async removeSegment(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Param('segmentId', ParseIntPipe) segmentId: number,
    @Query() origin: CrmSegmentChangeOriginDto,
  ) {
    return this.response.success(
      await this.members.remove(
        customerId,
        segmentId,
        await this.members.resolveOrigin(customerId, origin),
      ),
      'Cliente quitado del segmento',
    );
  }

  @Get('notes')
  @Permissions('store:customers:read')
  async notes(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Query() query: CrmNotesQueryDto,
  ) {
    const { data, total, page, limit } = await this.service.listNotes(
      customerId,
      query,
    );
    return this.response.paginated(data, total, page, limit);
  }

  @Post('notes')
  @Permissions('store:customers:update')
  async createNote(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Body() dto: CreateCrmCustomerNoteDto,
  ) {
    return this.response.success(
      await this.service.createNote(customerId, dto),
      'Nota guardada',
    );
  }

  @Patch('notes/:noteId')
  @Permissions('store:customers:update')
  async updateNote(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Param('noteId', ParseIntPipe) noteId: number,
    @Body() dto: UpdateCrmCustomerNoteDto,
  ) {
    return this.response.success(
      await this.service.updateNote(customerId, noteId, dto),
      'Nota actualizada',
    );
  }
}
