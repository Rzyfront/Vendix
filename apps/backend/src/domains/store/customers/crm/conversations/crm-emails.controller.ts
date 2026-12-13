import {
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { sendXlsxReport } from '@common/reports/report-response.util';
import { CrmEmailsService } from './crm-emails.service';
import {
  CrmEmailsFilterDto,
  CrmEmailsQueryDto,
  CustomerCrmEmailsQueryDto,
} from './dto/crm-emails.dto';

/**
 * QUI-1198 · Emails sent to store customers (plan S10).
 *
 *   GET  /store/customers/crm/emails                                          flat list (filters, page)
 *   GET  /store/customers/crm/emails/stats                                    counters per state
 *   GET  /store/customers/crm/emails/export                                   Excel (max 10 000 rows)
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

  @Get()
  @Permissions('store:crm_inbox:read')
  async list(@Query() query: CrmEmailsQueryDto) {
    const { data, total, page, limit } = await this.service.list(query);
    return this.response.paginated(data, total, page, limit);
  }

  // `stats` and `export` are declared before `:messageId` (plan D41).
  @Get('stats')
  @Permissions('store:crm_inbox:read')
  async stats(@Query() query: CrmEmailsFilterDto) {
    return this.response.success(await this.service.stats(query));
  }

  @Get('export')
  @Permissions('store:crm_inbox:read')
  @Header('Cache-Control', 'no-store')
  async export(
    @Query() query: CrmEmailsFilterDto,
    @Res() res: Response,
  ): Promise<void> {
    const { buffer, filename } = await this.service.exportReport(query);
    sendXlsxReport(res, buffer, filename);
  }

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

/**
 * Emails received by one customer, for the customer profile (plan S1.8):
 *
 *   GET /store/customers/:customerId/crm/emails   ?page&limit
 *
 * Inbox data, so it asks for `store:crm_inbox:read` and keeps the inbox
 * visibility; a customer of another store answers 404.
 */
@Controller('store/customers/:customerId/crm/emails')
@UseGuards(PermissionsGuard)
export class CustomerCrmEmailsController {
  constructor(
    private readonly service: CrmEmailsService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('store:crm_inbox:read')
  async list(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Query() query: CustomerCrmEmailsQueryDto,
  ) {
    const { data, total, page, limit } = await this.service.listForCustomer(
      customerId,
      query,
    );
    return this.response.paginated(data, total, page, limit);
  }
}
