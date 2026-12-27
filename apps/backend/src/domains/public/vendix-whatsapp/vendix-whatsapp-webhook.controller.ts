import { Body, Controller, Get, Headers, HttpCode, HttpStatus, Post, Query, Req } from '@nestjs/common';
import type { Request } from 'express';
import { Public } from '../../../common/decorators/public.decorator';
import { ResponseService } from '@common/responses/response.service';
import { VendixWhatsappWebhookService } from '../../../vendix-whatsapp/inbound/vendix-whatsapp-webhook.service';

/** Entrada de Meta del número de Vendix. La de las tiendas es otra. */
@Controller('public/meta/vendix-whatsapp/webhook')
export class VendixWhatsappWebhookController {
  constructor(
    private readonly webhook: VendixWhatsappWebhookService,
    private readonly response: ResponseService,
  ) {}

  @Public()
  @Get()
  verify(
    @Query('hub.mode') mode?: string,
    @Query('hub.verify_token') token?: string,
    @Query('hub.challenge') challenge?: string,
  ): Promise<string> {
    return this.webhook.verify(mode, token, challenge);
  }

  @Public()
  @Post()
  @HttpCode(HttpStatus.OK)
  async receive(
    @Body() payload: unknown,
    @Req() req: Request & { rawBody?: string },
    @Headers('x-hub-signature-256') signature?: string,
  ) {
    const result = await this.webhook.ingest(payload, req.rawBody, signature);
    return this.response.success(result, 'Webhook recibido');
  }
}
