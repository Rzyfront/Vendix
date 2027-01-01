import { Body, Controller, HttpCode, Param, ParseIntPipe, Post, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { PrepareLoyaltyRewardDto } from '../dto/loyalty-reward.dto';
import { LoyaltyRewardsService } from './loyalty-rewards.service';

@Controller('store/loyalty/rewards')
@UseGuards(PermissionsGuard)
export class LoyaltyRewardsController {
  constructor(
    private readonly rewards: LoyaltyRewardsService,
    private readonly response: ResponseService,
  ) {}

  /** Repetirlo devuelve el mismo código. Aquí el premio todavía no se aparta. */
  @Post(':id/prepare')
  @HttpCode(200)
  @Permissions('store:loyalty:redeem')
  async prepare(@Param('id', ParseIntPipe) id: number, @Body() dto: PrepareLoyaltyRewardDto) {
    return this.response.success(await this.rewards.prepare(id, dto.store_id, dto.card_code), 'Premio listo para usar');
  }
}
