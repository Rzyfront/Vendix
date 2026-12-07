import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { CrmCampaignsService } from './crm-campaigns.service';
import { CrmCampaignEmailService } from './crm-campaign-email.service';
import {
  CreateCrmCampaignDto,
  CrmCampaignContentDto,
  CrmCampaignLaunchAudienceDto,
  CrmCampaignRecipientsQueryDto,
  CrmCampaignTestEmailDto,
  CrmCampaignsQueryDto,
  LaunchCrmCampaignDto,
  SendCrmCampaignDto,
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
  ) {}

  @Post('estimate')
  async estimate(@Body() dto: CrmCampaignContentDto) {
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

  @Get(':id')
  async get(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.get(id));
  }

  @Post(':id/estimate')
  async estimateSaved(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(await this.service.estimateSaved(id));
  }

  @Post(':id/send')
  async send(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: SendCrmCampaignDto,
  ) {
    return this.response.success(
      await this.service.send(id, dto.confirm_estimated_cost),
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
    return this.response.success(
      await this.service.cancel(id),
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
