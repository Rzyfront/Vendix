import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseIntPipe, Post, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import type { PaymentCheckInput, PaymentCheckResult, PaymentCheckView } from '../contracts/payment-check.contract';
import { ApplyPaymentCheckDto, CreatePaymentCheckDto, PickPaymentCheckDto } from './payment-check.dto';
import { PaymentCheckService } from './payment-check.service';

/** QUI-1462 — «¿entró este pago?». Preguntar y validar son permisos distintos. */
@Controller('store/payment-checks')
@UseGuards(PermissionsGuard)
export class PaymentCheckController {
  constructor(
    private readonly checks: PaymentCheckService,
    private readonly responseService: ResponseService,
  ) {}

  @Post()
  @Permissions('store:payments:check')
  @HttpCode(HttpStatus.OK)
  async check(@Body() dto: CreatePaymentCheckDto) {
    const result = await this.checks.check({ ...dto, channel: 'screen' } as PaymentCheckInput);
    return this.responseService.success(await this.view(result), 'Consulta de pago');
  }

  @Get(':id')
  @Permissions('store:payments:check')
  async get(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(await this.view(await this.checks.get(id)), 'Consulta de pago');
  }

  @Post(':id/pick')
  @Permissions('store:payments:check')
  @HttpCode(HttpStatus.OK)
  async pick(@Param('id', ParseIntPipe) id: number, @Body() dto: PickPaymentCheckDto) {
    return this.responseService.success(await this.view(await this.checks.pick(id, dto.notice_id)), 'Consulta de pago');
  }

  @Post(':id/apply')
  @Permissions('store:payments:validate')
  @HttpCode(HttpStatus.OK)
  async apply(@Param('id', ParseIntPipe) id: number, @Body() dto: ApplyPaymentCheckDto) {
    return this.responseService.success(await this.view(await this.checks.apply(id, dto.payment_ref)), 'Pago aplicado a la venta');
  }

  private async view(result: PaymentCheckResult): Promise<PaymentCheckView> {
    return { ...result, message: await this.checks.describe(result) };
  }
}
