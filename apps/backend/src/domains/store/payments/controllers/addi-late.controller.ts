import { Body, Controller, HttpCode, HttpStatus, Param, ParseIntPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { ResponseService } from '../../../../common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { AddiLateAnswerDto } from '../dto/addi-late-answer.dto';
import { AddiPaymentsService } from '../services/addi-payments.service';

/**
 * QUI-1406 — la tienda dice cómo quedó una compra que Addi aprobó tarde y no confirmó
 * haber cancelado. Usa los permisos que ya cobran un pedido y atienden una solicitud de pago.
 */
@ApiTags('Payments - Addi')
@ApiBearerAuth()
@Controller('store/payments/addi')
@UseGuards(PermissionsGuard)
export class AddiLateController {
  constructor(
    private readonly addi: AddiPaymentsService,
    private readonly responseService: ResponseService,
  ) {}

  @Post('late-payment/:paymentId')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:orders:order_flow:create')
  @ApiOperation({ summary: 'Say how a late Addi payment of an order ended' })
  async answerPayment(
    @Param('paymentId', ParseIntPipe) paymentId: number,
    @Body() dto: AddiLateAnswerDto,
  ) {
    const result = await this.addi.answerLatePayment(
      this.storeId(), paymentId, dto.answer, RequestContextService.getUserId() ?? null,
    );
    return this.responseService.success(result, result.message);
  }

  @Post('late-request/:requestId')
  @HttpCode(HttpStatus.OK)
  @Permissions('store:payment_requests:manage')
  @ApiOperation({ summary: 'Say how a late Addi purchase of a payment request ended' })
  async answerRequest(
    @Param('requestId', ParseIntPipe) requestId: number,
    @Body() dto: AddiLateAnswerDto,
  ) {
    const result = await this.addi.answerLateRequest(
      this.storeId(), requestId, dto.answer, RequestContextService.getUserId() ?? null,
    );
    return this.responseService.success(result, result.message);
  }

  private storeId(): number {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return storeId;
  }
}
