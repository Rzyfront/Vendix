import { Body, Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { SkipSubscriptionGate } from '../decorators/skip-subscription-gate.decorator';
import { RewardsSeenDto } from '../dto/rewards-seen.dto';
import { StoreRewardsService } from '../services/store-rewards.service';

/** Rewards of the CURRENT store: it always comes from the request context. */
@UseGuards(PermissionsGuard, RolesGuard)
@Roles(UserRole.OWNER, UserRole.SUPER_ADMIN)
@SkipSubscriptionGate()
@Controller('store/subscriptions/rewards')
export class StoreRewardsController {
  constructor(
    private readonly rewards: StoreRewardsService,
    private readonly responseService: ResponseService,
  ) {}

  @Permissions('subscriptions:read')
  @Get()
  async list() {
    return this.responseService.success(
      await this.rewards.list(this.storeId()),
      'Store rewards',
    );
  }

  /** Only the owner: support looking at the store must not use up the notice. */
  @Permissions('subscriptions:read')
  @Roles(UserRole.OWNER)
  @Post('seen')
  @HttpCode(200)
  async seen(@Body() dto: RewardsSeenDto) {
    await this.rewards.markSeen(this.storeId(), dto.ids);
    return this.responseService.success(null, 'Rewards seen');
  }

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }
}
