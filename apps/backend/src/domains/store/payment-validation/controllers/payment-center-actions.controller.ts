import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ResponseService } from '@common/responses/response.service';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { PaymentMatchingService } from '../services/payment-matching.service';
import { PaymentValidationActionsService } from '../services/payment-validation-actions.service';
import {
  DiscardNoticeDto,
  LinkNoticeDto,
  RejectPaymentDto,
  ValidatePaymentDto,
} from '../dto/payment-actions.dto';

/**
 * QUI-1197 — acciones del módulo Pagos: validar, rechazar, enlazar y
 * descartar avisos, y candidatos con puntaje. Ver `store:payments:view` /
 * `store:payments:validate` (no dependen del permiso de configuración).
 */
@Controller('store/payment-center')
@UseGuards(PermissionsGuard)
export class PaymentCenterActionsController {
  constructor(
    private readonly actions: PaymentValidationActionsService,
    private readonly matching: PaymentMatchingService,
    private readonly responseService: ResponseService,
  ) {}

  @Post('payments/:ref/validate')
  @Permissions('store:payments:validate')
  @HttpCode(HttpStatus.OK)
  async validate(@Param('ref') ref: string, @Body() dto: ValidatePaymentDto) {
    const result = await this.actions.validate(ref, dto);
    return this.responseService.success(result, 'Pago validado');
  }

  @Post('payments/:ref/reject')
  @Permissions('store:payments:validate')
  @HttpCode(HttpStatus.OK)
  async reject(@Param('ref') ref: string, @Body() dto: RejectPaymentDto) {
    const result = await this.actions.reject(ref, dto);
    return this.responseService.success(result, 'Pago rechazado');
  }

  @Get('payments/:ref/candidates')
  @Permissions('store:payments:view')
  async paymentCandidates(@Param('ref') ref: string) {
    const result = await this.matching.candidatesForPayment(ref);
    return this.responseService.success(result, 'Avisos candidatos del pago');
  }

  @Get('notices/:id/candidates')
  @Permissions('store:payments:view')
  async noticeCandidates(@Param('id', ParseIntPipe) id: number) {
    const result = await this.matching.candidatesForNotice(id);
    return this.responseService.success(result, 'Pagos candidatos del aviso');
  }

  @Post('notices/:id/link')
  @Permissions('store:payments:validate')
  @HttpCode(HttpStatus.OK)
  async linkNotice(@Param('id', ParseIntPipe) id: number, @Body() dto: LinkNoticeDto) {
    const result = await this.actions.linkNotice(id, dto);
    return this.responseService.success(result, 'Aviso enlazado y pago validado');
  }

  @Post('notices/:id/discard')
  @Permissions('store:payments:validate')
  @HttpCode(HttpStatus.OK)
  async discardNotice(@Param('id', ParseIntPipe) id: number, @Body() dto: DiscardNoticeDto) {
    const result = await this.actions.discardNotice(id, dto);
    return this.responseService.success(result, 'Aviso descartado');
  }
}
