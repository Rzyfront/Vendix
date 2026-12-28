import { Body, Controller, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { ResponseService } from '../../../common/responses/response.service';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { SkipSubscriptionGate } from '../subscriptions/decorators/skip-subscription-gate.decorator';
import { ClaimPaymentVoiceDto } from './payment-voice.dto';
import { PaymentVoiceService } from './payment-voice.service';

/** QUI-1465 — anuncio en voz alta de los pagos. */
@Controller('store/payment-voice')
@UseGuards(PermissionsGuard)
export class PaymentVoiceController {
  constructor(
    private readonly voice: PaymentVoiceService,
    private readonly responseService: ResponseService,
  ) {}

  /**
   * Un equipo pide decir un pago; solo quien gana recibe el texto. Con el permiso
   * de ver órdenes: el texto no dice nada que la orden no muestre. No escribe
   * datos del negocio, por eso no pasa por la compuerta de suscripción.
   */
  @Post('claim')
  @Permissions('store:orders:read')
  @SkipSubscriptionGate()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @HttpCode(HttpStatus.OK)
  async claim(@Body() dto: ClaimPaymentVoiceDto) {
    return this.responseService.success(await this.voice.claim(dto));
  }
}
