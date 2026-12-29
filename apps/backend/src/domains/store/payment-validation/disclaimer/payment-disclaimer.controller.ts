import { Body, Controller, Get, Post, UseGuards } from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { AcceptDisclaimerDto } from './accept-disclaimer.dto';
import { PaymentDisclaimerService } from './payment-disclaimer.service';

/** QUI-1464 — aviso de responsabilidad: lo ve quien ve los pagos y lo acepta quien configura el asistente. */
@Controller('store/payment-center')
@UseGuards(PermissionsGuard)
export class PaymentDisclaimerController {
  constructor(
    private readonly disclaimer: PaymentDisclaimerService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('assistant/disclaimer')
  @Permissions('store:payments:view')
  async get() {
    return this.responseService.success(await this.disclaimer.get(), 'Aviso de responsabilidad obtenido');
  }

  @Post('assistant/disclaimer/accept')
  @ApiOperation({ summary: 'Aceptar el aviso de responsabilidad de la validación automática' })
  @Permissions('store:payments:validate')
  async accept(@Body() dto: AcceptDisclaimerDto) {
    return this.responseService.success(await this.disclaimer.accept(dto.version), 'Aviso de responsabilidad aceptado');
  }
}
