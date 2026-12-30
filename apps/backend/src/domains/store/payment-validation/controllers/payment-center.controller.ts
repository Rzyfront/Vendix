import {
  Body,
  Controller,
  Get,
  Param,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation } from '@nestjs/swagger';
import type { Response } from 'express';
import { PermissionsGuard } from '../../../auth/guards/permissions.guard';
import { Permissions } from '../../../auth/decorators/permissions.decorator';
import { ResponseService } from '@common/responses/response.service';
import { PaymentCenterQueryService } from '../services/payment-center-query.service';
import { PaymentNoticesQueryService } from '../services/payment-notices-query.service';
import { PaymentAssistantSettingsService } from '../services/payment-assistant-settings.service';
import { OrderPaymentSealService } from '../services/order-payment-seal.service';
import { PaymentNoticeRawService } from '../services/payment-notice-raw.service';
import {
  OrderSealsQueryDto,
  PaymentCenterQueryDto,
  PaymentNoticesQueryDto,
} from '../dto/payment-center-query.dto';
import { OrderAutoFinishService } from '../auto-finish/order-auto-finish.service';
import { UpdateAssistantSettingsDto } from '../dto/assistant-settings.dto';
import { NoticeSourceQueryDto } from '../dto/notice-sources.dto';

/**
 * Módulo Pagos (QUI-1197): lectura del centro de pagos, bandeja de avisos y
 * configuración del asistente. Ver/validar son permisos propios: no dependen
 * del permiso de configuración (ticket 1). Las acciones de validar/rechazar
 * viven en `PaymentCenterActionsController`.
 */
@Controller('store/payment-center')
@UseGuards(PermissionsGuard)
export class PaymentCenterController {
  constructor(
    private readonly payments: PaymentCenterQueryService,
    private readonly notices: PaymentNoticesQueryService,
    private readonly settings: PaymentAssistantSettingsService,
    private readonly raw: PaymentNoticeRawService,
    private readonly autoFinish: OrderAutoFinishService,
    private readonly seals: OrderPaymentSealService,
    private readonly responseService: ResponseService,
  ) {}

  @Get('payments')
  @Permissions('store:payments:view')
  async listPayments(@Query() query: PaymentCenterQueryDto) {
    const result = await this.payments.list(query);
    return this.responseService.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
      'Pagos obtenidos',
    );
  }

  // Antes de `payments/:ref` para que «summary» no se lea como referencia.
  @Get('payments/summary')
  @Permissions('store:payments:view')
  async summary(@Query() query: PaymentCenterQueryDto) {
    return this.responseService.success(
      await this.payments.summary(query),
      'Resumen de pagos obtenido',
    );
  }

  @Get('payments/:ref')
  @Permissions('store:payments:view')
  async detail(@Param('ref') ref: string) {
    return this.responseService.success(
      await this.payments.detail(ref),
      'Pago obtenido',
    );
  }

  /** QUI-1520: sello de Vendix de las órdenes (validada o posible estafa); lo ve quien ve la orden. */
  @Get('orders/seals')
  @Permissions('store:orders:read')
  async orderSeals(@Query() query: OrderSealsQueryDto) {
    return this.responseService.success(await this.seals.ofOrders(query.ids), 'Sellos de pago obtenidos');
  }

  /** Marca «Por verificar» de las transferencias de una orden. */
  @Get('orders/:orderId/verification')
  @Permissions('store:payments:view')
  async orderVerification(@Param('orderId', ParseIntPipe) orderId: number) {
    return this.responseService.success(await this.payments.ofOrder(orderId), 'Verificación de pagos obtenida');
  }

  /** QUI-1489: por qué sigue abierta una orden con su pago validado; `null` si no aplica. */
  @Get('orders/:orderId/auto-finish')
  @Permissions('store:orders:read')
  async orderAutoFinish(@Param('orderId', ParseIntPipe) orderId: number) {
    return this.responseService.success(await this.autoFinish.statusOf(orderId), 'Finalización de la orden obtenida');
  }

  @Get('queue')
  @Permissions('store:payments:view')
  async queue(@Query() query: PaymentCenterQueryDto) {
    const result = await this.payments.queue(query);
    return this.responseService.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
      'Pagos por verificar obtenidos',
    );
  }

  @Get('notices')
  @Permissions('store:payments:view')
  async listNotices(@Query() query: PaymentNoticesQueryDto) {
    const result = await this.notices.list(query);
    return this.responseService.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
      'Avisos del banco obtenidos',
    );
  }

  @Get('notices/:id')
  @Permissions('store:payments:view')
  async noticeDetail(@Param('id', ParseIntPipe) id: number) {
    return this.responseService.success(
      await this.notices.detail(id),
      'Aviso del banco obtenido',
    );
  }

  /**
   * D18: descarga el correo original (.eml) del aviso mientras exista, para
   * ajustar el lector con avisos reales. Contiene datos del pagador: exige
   * el permiso de validar, solo avisos de la tienda y queda auditado.
   */
  @Get('notices/:id/raw')
  @Permissions('store:payments:validate')
  async noticeRaw(
    @Param('id', ParseIntPipe) id: number,
    @Res({ passthrough: true }) response: Response,
  ): Promise<StreamableFile> {
    const file = await this.raw.download(id);
    response.setHeader('Content-Type', 'message/rfc822');
    response.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    response.setHeader('Content-Length', String(file.contents.length));
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'private, no-store');
    response.setHeader('X-Raw-Expires-At', file.expires_at);
    return new StreamableFile(file.contents);
  }

  @Get('assistant/settings')
  @Permissions('store:payments:view')
  async getSettings(@Query() { source_id }: NoticeSourceQueryDto) {
    return this.responseService.success(
      await this.settings.get(source_id),
      'Configuración del asistente obtenida',
    );
  }

  @Patch('assistant/settings')
  @ApiOperation({ summary: 'Cambiar el asistente de pagos' })
  @Permissions('store:payments:validate')
  async updateSettings(@Body() dto: UpdateAssistantSettingsDto, @Query() { source_id }: NoticeSourceQueryDto) {
    return this.responseService.success(
      await this.settings.update(dto, source_id),
      'Configuración del asistente actualizada',
    );
  }

  @Post('assistant/mailbox/rotate')
  @Permissions('store:payments:validate')
  async rotateMailbox(@Query() { source_id }: NoticeSourceQueryDto) {
    return this.responseService.success(
      await this.settings.rotateMailbox(source_id),
      'Dirección de avisos renovada',
    );
  }

  /** Revela un secreto de un solo uso: exige el permiso de validar. */
  @Get('assistant/gmail-code')
  @Permissions('store:payments:validate')
  async gmailCode(@Query() { source_id }: NoticeSourceQueryDto) {
    return this.responseService.success(
      await this.settings.gmailCode(source_id),
      'Código de confirmación de Gmail',
    );
  }

  @Get('assistant/status')
  @Permissions('store:payments:view')
  async status() {
    return this.responseService.success(
      await this.settings.status(),
      'Estado de la conexión obtenido',
    );
  }
}
