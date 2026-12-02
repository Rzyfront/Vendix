import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { AiTopupService } from '../services/ai-topup.service';
import { AiTopupPurchaseDto } from '../dto/ai-topup-purchase.dto';

/**
 * Cuotas de IA T7 — paid AI token top-ups of the CURRENT store.
 * The store always comes from the request context, never from the body or
 * the URL, so a store can only see and buy its own top-ups.
 */
@UseGuards(PermissionsGuard, RolesGuard)
@Roles(UserRole.OWNER, UserRole.SUPER_ADMIN)
@Controller('store/subscriptions/ai-topups')
export class AiTopupController {
  constructor(
    private readonly topups: AiTopupService,
    private readonly responseService: ResponseService,
  ) {}

  /** Offer, live balance and live/in-flight top-ups (confirms pending ones). */
  @Permissions('subscriptions:read')
  @Get()
  async list() {
    const result = await this.topups.listForStore(this.storeId());
    return this.responseService.success(result, 'AI top-ups');
  }

  /** Buys one top-up with the subscription's saved card. */
  @Permissions('subscriptions:write')
  @Post()
  async purchase(@Body() dto: AiTopupPurchaseDto) {
    const result = await this.topups.purchase(this.storeId(), {
      idempotencyKey: dto.idempotency_key,
    });
    return this.responseService.success(result, 'AI top-up purchase');
  }

  /**
   * Re-checks a pending top-up with the gateway. Write permission (it can
   * settle the row) and throttled: each call is a Wompi lookup. The modal
   * polls 8 times in ~32 s, well under the limit.
   */
  @Permissions('subscriptions:write')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post(':id/confirm')
  async confirm(@Param('id', ParseIntPipe) id: number) {
    const result = await this.topups.confirm(this.storeId(), id);
    return this.responseService.success(result, 'AI top-up status');
  }

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return storeId;
  }
}
