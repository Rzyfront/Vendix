import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { PermissionsGuard } from '../../../../auth/guards/permissions.guard';
import { Permissions } from '../../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { CrmAdsService } from './crm-ads.service';
import {
  CreateCrmAdCampaignDto,
  CrmAdsReportQueryDto,
  UpdateCrmAdCampaignDto,
  UpdateCrmAdDto,
} from './dto/crm-ads.dto';

/**
 * QUI-1216 · Meta ads of the CRM. Existing permissions only (any of each list):
 * - report: who reads analytics or runs CRM campaigns;
 * - catalog (also the segment builder selects): who reads customers, builds
 *   segments or reads analytics;
 * - campaign labels and investment: who runs CRM campaigns.
 */
@Controller('store/customers/crm/ads')
@UseGuards(PermissionsGuard)
export class CrmAdsController {
  constructor(
    private readonly service: CrmAdsService,
    private readonly response: ResponseService,
  ) {}

  @Get('report')
  @Permissions('store:analytics:read', 'store:crm_campaigns:send')
  async report(@Query() query: CrmAdsReportQueryDto) {
    return this.response.success(await this.service.report(query));
  }

  @Get('campaigns')
  // `crm_campaigns:send` too: whoever manages ads needs both lists.
  @Permissions(
    'store:customers:read',
    'store:crm_segments:manage',
    'store:analytics:read',
    'store:crm_campaigns:send',
  )
  async campaigns() {
    return this.response.success(await this.service.listCampaigns());
  }

  @Post('campaigns')
  @Permissions('store:crm_campaigns:send')
  async createCampaign(@Body() dto: CreateCrmAdCampaignDto) {
    return this.response.success(
      await this.service.createCampaign(dto),
      'Campaña creada',
    );
  }

  @Patch('campaigns/:id')
  @Permissions('store:crm_campaigns:send')
  async updateCampaign(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateCrmAdCampaignDto,
  ) {
    return this.response.success(
      await this.service.updateCampaign(id, dto),
      'Campaña actualizada',
    );
  }

  @Delete('campaigns/:id')
  @Permissions('store:crm_campaigns:send')
  async deleteCampaign(@Param('id', ParseIntPipe) id: number) {
    return this.response.success(
      await this.service.deleteCampaign(id),
      'Campaña eliminada',
    );
  }

  @Get()
  // `crm_campaigns:send` too: whoever manages ads needs both lists.
  @Permissions(
    'store:customers:read',
    'store:crm_segments:manage',
    'store:analytics:read',
    'store:crm_campaigns:send',
  )
  async list() {
    return this.response.success(await this.service.listAds());
  }

  @Patch(':id')
  @Permissions('store:crm_campaigns:send')
  async update(
    @Param('id', ParseIntPipe) id: number,
    @Body() dto: UpdateCrmAdDto,
  ) {
    return this.response.success(
      await this.service.updateAd(id, dto),
      'Anuncio actualizado',
    );
  }
}
