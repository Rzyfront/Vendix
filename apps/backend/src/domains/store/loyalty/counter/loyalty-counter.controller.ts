import { Body, Controller, Get, HttpCode, Post, UseGuards } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { ErrorCodes, VendixHttpException } from '../../../../common/errors';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { CreateLoyaltyCardDto, ScanLoyaltyCardDto } from '../dto/loyalty-cards.dto';
import { LoyaltyCounterService } from './loyalty-counter.service';

/** La tarjeta de fidelidad en la caja y en la mesa. */
@Controller('store/loyalty')
@UseGuards(PermissionsGuard)
export class LoyaltyCounterController {
  constructor(
    private readonly counter: LoyaltyCounterService,
    private readonly response: ResponseService,
  ) {}

  /** Apagada responde `open: false`, no un error: la caja pregunta siempre. */
  @Get('counter')
  @Permissions('store:loyalty:read')
  async status() {
    return this.response.success(await this.counter.status(staff().store_id));
  }

  /** No es solo leer: el cliente de otra sede queda también en esta. */
  @Post('scan')
  @HttpCode(200)
  @Permissions('store:loyalty:enroll')
  async scan(@Body() { code }: ScanLoyaltyCardDto) {
    return this.response.success(await this.counter.scan(staff().store_id, code));
  }

  @Post('cards')
  @Permissions('store:loyalty:enroll')
  async enroll(@Body() dto: CreateLoyaltyCardDto) {
    const { store_id, user_id } = staff();
    return this.response.created(await this.counter.enroll(store_id, user_id, dto), 'Tarjeta activada');
  }
}

function staff(): { store_id: number; user_id: number } {
  const { store_id, user_id } = RequestContextService.getContext() ?? {};
  if (!store_id || !user_id) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
  return { store_id, user_id };
}
