import {
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { CrmEmailsService } from './crm-emails.service';

/**
 * QUI-1198 · Emails sent to store customers (plan S10).
 *
 *   GET  /store/customers/crm/emails/:messageId                               detail
 *   GET  /store/customers/crm/emails/:messageId/preview                       stored HTML
 *   GET  /store/customers/crm/emails/:messageId/attachments/:attachmentId/url signed URL (300 s)
 *   POST /store/customers/crm/emails/:messageId/resend                        same email again
 *
 * Same visibility as the inbox: the service scopes by store and, without
 * `store:crm_inbox:assign`, by assigned conversation.
 */
@Controller('store/customers/crm/emails')
@UseGuards(PermissionsGuard)
export class CrmEmailsController {
  constructor(
    private readonly service: CrmEmailsService,
    private readonly response: ResponseService,
  ) {}

  @Get(':messageId')
  @Permissions('store:crm_inbox:read')
  async findOne(@Param('messageId', ParseIntPipe) messageId: number) {
    return this.response.success(await this.service.findOne(messageId));
  }

  /** The HTML is only rendered by the client inside a sandboxed iframe. */
  @Get(':messageId/preview')
  @Permissions('store:crm_inbox:read')
  @Header('Content-Security-Policy', "sandbox; default-src 'none'")
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Cache-Control', 'no-store')
  async preview(@Param('messageId', ParseIntPipe) messageId: number) {
    return this.response.success(await this.service.preview(messageId));
  }

  @Get(':messageId/attachments/:attachmentId/url')
  @Permissions('store:crm_inbox:read')
  @Header('Cache-Control', 'no-store')
  async attachmentUrl(
    @Param('messageId', ParseIntPipe) messageId: number,
    @Param('attachmentId', ParseIntPipe) attachmentId: number,
  ) {
    return this.response.success(
      await this.service.attachmentUrl(messageId, attachmentId),
    );
  }

  @Post(':messageId/resend')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:crm_inbox:manage')
  async resend(@Param('messageId', ParseIntPipe) messageId: number) {
    return this.response.success(
      await this.service.resend(messageId),
      'Email resent',
    );
  }
}
