import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { sendXlsxReport } from '@common/reports/report-response.util';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { CrmCampaignsService } from './crm-campaigns.service';
import { CrmCampaignEmailService } from './crm-campaign-email.service';
import { CrmCampaignHistoryService } from './crm-campaign-history.service';
import { CrmCampaignFollowUpService } from './crm-campaign-follow-up.service';
import {
  CreateCrmCampaignDto,
  CrmCampaignContentDto,
  CrmCampaignFollowUpDto,
  CrmCampaignHistoryQueryDto,
  CrmCampaignLaunchAudienceDto,
  CrmCampaignPageQueryDto,
  CrmCampaignRecipientsQueryDto,
  CrmCampaignSendWindowQueryDto,
  CrmCampaignTestEmailDto,
  CrmCampaignsQueryDto,
  EstimateCrmCampaignDto,
  EstimateSavedCrmCampaignDto,
  LaunchCrmCampaignDto,
  RescheduleCrmCampaignDto,
  SendCrmCampaignDto,
  UpdateCrmCampaignDto,
} from './dto/crm-campaigns.dto';

/**
 * Marketing campaigns (PLAN-CRM §4.7). Every route needs
 * `store:crm_campaigns:send`: campaigns spend money and reach customers.
 */
@Controller('store/customers/crm/campaigns')
@UseGuards(PermissionsGuard)
@Permissions('store:crm_campaigns:send')
export class CrmCampaignsController {
  constructor(
    private readonly service: CrmCampaignsService,
    private readonly emailService: CrmCampaignEmailService,
    private readonly response: ResponseService,
    private readonly history: CrmCampaignHistoryService,
    private readonly followUp: CrmCampaignFollowUpService,
  ) {}

  @Post('estimate')
  async estimate(@Body() dto: EstimateCrmCampaignDto) {
    return this.response.success(await this.service.estimate(dto));
  }

  /** Test email of a library template to the current user (QUI-1131). */
  @Post('test-email')
  async testEmail(@Body() dto: CrmCampaignTestEmailDto) {
    return this.response.success(
      await this.emailService.sendTest(dto.email_template_id),
      'Correo de prueba enviado',
    );
  }

  @Get()
  async list(@Query() query: CrmCampaignsQueryDto) {
    const { data, total, page, limit } = await this.service.list(query);
    return this.response.paginated(data, total, page, limit);
  }

  @Post()
  async create(@Body() dto: CreateCrmCampaignDto) {
    return this.response.success(
      dto.prepared
        ? await this.service.createPrepared(dto)
        : await this.service.create(dto),
      dto.prepared ? 'Campaña guardada lista para lanzar' : 'Campaña creada',
    );
  }

  /** When a send confirmed now, or for `at`, goes out by the legal hours (QUI-1495). Before `:id`. */
  @Get('send-window')
  async sendWindow(@Query() query: CrmCampaignSendWindowQueryDto) {
    return this.response.success(
      query.channel === 'loyalty_card'
        ? await this.service.cardNoticeWindow(query.at)
        : this.service.sendWindow(query.at),
    );
  }

  /** Every confirmed send, with search and filters (QUI-1482). Before `:id`. */
  @Get('history')
  async listHistory(@Query() query: CrmCampaignHistoryQueryDto) {
    const { data, total, page, limit } = await this.history.list(query);
    return this.response.paginated(data, total, page, limit);
  }

  /** Campaigns one customer received (QUI-1482). */
  @Get('by-customer/:customerId')
  async listForCustomer(
    @Param('customerId', ParseIntPipe) customerId: number,
    @Query() query: CrmCampaignPageQueryDto,
  ) {
    const { data, total, page, limit } = await this.history.forCustomer(customerId, query);
    return this.response.paginated(data, total, page, limit);
  }

  @Get(':id')
  async get(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.history.get(id));
  }

  /** Excel of a send: summary and every recipient (QUI-1482). */
  @Get(':id/export')
  @Header('Cache-Control', 'no-store')
  async export(@Param('id', ParseIntPipe) id: number, @Res() res: Response): Promise<void> {
    const { buffer, filename } = await this.history.exportReport(id);
    sendXlsxReport(res, buffer, filename);
  }

  /** Recipients and cost of sending again only what failed (QUI-1482). */
  @Post(':id/retry/estimate')
  async estimateRetry(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.history.estimateRetry(id));
  }

  @Post(':id/retry')
  async retry(@Param('id', ParseIntPipe) id: number, @Body() dto: SendCrmCampaignDto) {
    return this.response.success(
      await this.history.retry(id, dto.confirm_estimated_cost),
      'Reintento iniciado',
    );
  }

  /** A segment, tasks or opportunities with a group of a send (QUI-1482). */
  @Post(':id/follow-up')
  async createFollowUp(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CrmCampaignFollowUpDto,
  ) {
    return this.response.success(await this.followUp.create(id, dto), 'Seguimiento creado');
  }

  /** Edits a draft or a prepared campaign; what was sent never changes (QUI-1482). */
  @Patch(':id')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateCrmCampaignDto,
  ) {
    return this.response.success(
      await this.service.update(id, dto),
      'Campaña actualizada',
    );
  }

  /** Recipients and cost of the scheduled sends with this new content (QUI-1482). */
  @Post(':id/scheduled/estimate')
  async estimateScheduled(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CrmCampaignContentDto,
  ) {
    return this.response.success(await this.service.estimateScheduled(id, dto));
  }

  /** A new prepared campaign with the same content (QUI-1482). */
  @Post(':id/duplicate')
  async duplicate(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(
      await this.service.duplicate(id),
      'Campaña duplicada',
    );
  }

  /** Moves a scheduled send that has not started (QUI-1482). */
  @Post(':id/reschedule')
  async reschedule(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: RescheduleCrmCampaignDto,
  ) {
    await this.service.reschedule(id, dto);
    return this.response.success(
      await this.history.get(id),
      'Envío reprogramado',
    );
  }

  @Post(':id/estimate')
  async estimateSaved(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto?: EstimateSavedCrmCampaignDto,
  ) {
    return this.response.success(await this.service.estimateSaved(id, dto?.scheduled_at));
  }

  @Post(':id/send')
  async send(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SendCrmCampaignDto,
  ) {
    await this.service.send(id, dto.confirm_estimated_cost, null, dto.confirm_prizes);
    return this.response.success(
      // As the detail reads it: with who sent it and its cost.
      await this.history.get(id),
      'Campaña confirmada',
    );
  }

  /** Summary of launching a prepared campaign to these segments (QUI-1133). */
  @Post(':id/launch/estimate')
  async estimateLaunch(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: CrmCampaignLaunchAudienceDto,
  ) {
    return this.response.success(await this.service.estimateLaunch(id, dto));
  }

  /** Launches a prepared campaign now or scheduled; returns the new send. */
  @Post(':id/launch')
  async launch(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: LaunchCrmCampaignDto,
  ) {
    return this.response.success(
      await this.service.launch(id, dto),
      'Campaña lanzada',
    );
  }

  @Post(':id/cancel')
  async cancel(@Param('id', ParseIntPipe) id: number) {
    await this.service.cancel(id);
    return this.response.success(
      await this.history.get(id),
      'Campaña cancelada',
    );
  }

  @Get(':id/recipients')
  async recipients(
    @Param('id', ParseIntPipe) id: number,
    @Query() query: CrmCampaignRecipientsQueryDto,
  ) {
    const { data, total, page, limit } = await this.service.recipients(id, query);
    return this.response.paginated(data, total, page, limit);
  }
}
