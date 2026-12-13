import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, UseGuards } from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { ReanalyzePaymentDto } from './dto/payment-ai.dto';
import { PaymentAiQueryService } from './payment-ai-query.service';

/**
 * QUI-1197 F4 — IA opcional del asistente de pagos. Ver la lectura y el saldo
 * exige `store:payments:view`; «Volver a analizar» (cobra de nuevo) exige
 * `store:payments:validate`. Todo va acotado a la tienda del contexto.
 */
@Controller('store/payment-center')
@UseGuards(PermissionsGuard)
export class PaymentAiController {
  constructor(
    private readonly query: PaymentAiQueryService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('payments/:ref/ai')
  @Permissions('store:payments:view')
  async detail(@Param('ref') ref: string) {
    return this.responseService.success(await this.query.get(ref), 'Lectura del comprobante obtenida');
  }

  @Post('payments/:ref/ai/reanalyze')
  @Permissions('store:payments:validate')
  @HttpCode(HttpStatus.OK)
  async reanalyze(@Param('ref') ref: string, @Body() dto: ReanalyzePaymentDto) {
    const result = await this.query.reanalyze(ref, dto?.confirm);
    return this.responseService.success(result, 'Análisis solicitado');
  }

  @Get('assistant/ai-usage')
  @Permissions('store:payments:view')
  async usage() {
    return this.responseService.success(await this.query.usage(), 'Consumo de IA del asistente obtenido');
  }
}
