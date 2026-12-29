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
import { Throttle } from '@nestjs/throttler';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '../../../../common/responses/response.service';
import { VendixHttpException, ErrorCodes } from '../../../../common/errors';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Roles } from '../../../auth/decorators/roles.decorator';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { UserRole } from '../../../auth/enums/user-role.enum';
import { AiTopupInvoiceQueueService } from '../services/ai-topup-invoice-queue.service';
import { AiTopupService } from '../services/ai-topup.service';
import { AiTopupPurchaseDto } from '../dto/ai-topup-purchase.dto';
import { AiTopupAbandonDto, AiTopupConfirmDto, AiTopupHistoryQueryDto } from '../dto/ai-topup-query.dto';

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
    private readonly invoices: AiTopupInvoiceQueueService,
    private readonly responseService: ResponseService,
  ) {}

  /** Sizes on sale, live balance and live/in-flight top-ups (confirms pending ones). */
  @Permissions('subscriptions:read')
  @Get()
  async list() {
    const [summary, billing_data_required] = await Promise.all([
      this.topups.listForStore(this.storeId()),
      this.invoices.needsBillingData(this.storeId()),
    ]);
    return this.responseService.success({ ...summary, billing_data_required }, 'AI top-ups');
  }

  /** Paid, returned and in-flight top-ups of the store, newest first. */
  @Permissions('subscriptions:read')
  @Get('history')
  async history(@Query() query: AiTopupHistoryQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 10;
    const { items, total } = await this.topups.listHistory(this.storeId(), { page, limit });
    return this.responseService.paginated(items, total, page, limit, 'AI top-up history');
  }

  /** Buys one size with the saved card or in Wompi's window (PSE, Nequi...). */
  @Permissions('subscriptions:write')
  @Post()
  async purchase(@Body() dto: AiTopupPurchaseDto) {
    await this.invoices.requireBillingData(this.storeId(), dto.billing_profile);
    const result = await this.topups.purchase(this.storeId(), {
      idempotencyKey: dto.idempotency_key,
      offerCode: dto.offer_code,
      offerVersion: dto.offer_version,
      paymentMethod: dto.payment_method,
      userId: this.userId(),
      returnUrl: dto.return_url,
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
  async confirm(@Param('id', ParseIntPipe) id: number, @Body() dto: AiTopupConfirmDto) {
    const result = await this.topups.confirm(this.storeId(), id, {
      userId: this.userId(),
      returnUrl: dto.return_url,
    });
    return this.responseService.success(result, 'AI top-up status');
  }

  /** Leaves an unfinished PSE/Nequi payment to start another one. */
  @Permissions('subscriptions:write')
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post(':id/abandon')
  async abandon(@Param('id', ParseIntPipe) id: number, @Body() dto: AiTopupAbandonDto) {
    const result = await this.topups.abandon(this.storeId(), id, {
      acceptDoubleCharge: dto.accept_double_charge,
    });
    return this.responseService.success(result, 'AI top-up left');
  }

  private userId(): number | null {
    return RequestContextService.getContext()?.user_id ?? null;
  }

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    return storeId;
  }
}
