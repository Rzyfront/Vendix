import { Body, Controller, Get, Patch, UseGuards } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { UpdateLoyaltyNoticeSettingsDto } from '../dto/loyalty-notice-settings.dto';
import { LoyaltyNoticeSettingsService } from './loyalty-notice-settings.service';

/** Los avisos de la tarjeta en la tienda. */
@Controller('store/loyalty/notice-settings')
@UseGuards(PermissionsGuard)
export class LoyaltyNoticeSettingsController {
  constructor(
    private readonly notices: LoyaltyNoticeSettingsService,
    private readonly response: ResponseService,
  ) {}

  @Get()
  @Permissions('store:loyalty:manage')
  async read() {
    return this.response.success(await this.notices.read(currentStaff().store_id));
  }

  /** Las plantillas de promociones de la tienda y, si no sirven para los avisos, por qué. */
  @Get('templates')
  @Permissions('store:loyalty:manage')
  async templates() {
    return this.response.success(await this.notices.templates(currentStaff().store_id));
  }

  @Patch()
  @Permissions('store:loyalty:manage')
  async update(@Body() dto: UpdateLoyaltyNoticeSettingsDto) {
    return this.response.updated(await this.notices.update(currentStaff(), dto), 'Avisos guardados');
  }
}

function currentStaff() {
  const { store_id, organization_id, user_id } = RequestContextService.getContext() ?? {};
  if (!store_id || !organization_id || !user_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
  return { store_id, organization_id, user_id };
}
