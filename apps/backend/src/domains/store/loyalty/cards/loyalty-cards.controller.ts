import { Body, Controller, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { ConfirmLoyaltyCardDto } from '../dto/loyalty-cards.dto';
import { LoyaltyCardsService } from './loyalty-cards.service';

/** La tarjeta de fidelidad en la caja. */
@Controller('store/loyalty/cards')
@UseGuards(PermissionsGuard)
export class LoyaltyCardsController {
  constructor(
    private readonly cards: LoyaltyCardsService,
    private readonly response: ResponseService,
  ) {}

  @Post(':id/confirm')
  @HttpCode(200)
  @Permissions('store:loyalty:redeem')
  async confirm(@Param('id', ParseUUIDPipe) id: string, @Body() dto: ConfirmLoyaltyCardDto) {
    const { store_id, user_id } = RequestContextService.getContext() ?? {};
    if (!store_id || !user_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return this.response.success(
      await this.cards.confirmAtCounter({
        card_public_id: id,
        store_id,
        user_id,
        customer_id: dto.customer_id,
      }),
      'Tarjeta confirmada',
    );
  }
}
