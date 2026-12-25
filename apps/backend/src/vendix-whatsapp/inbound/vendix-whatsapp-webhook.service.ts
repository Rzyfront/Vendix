import { createHmac, timingSafeEqual } from 'crypto';
import { ForbiddenException, Injectable } from '@nestjs/common';
import { VendixWhatsappConfigService } from '../config/vendix-whatsapp-config.service';
import { parseWebhook } from './vendix-whatsapp-inbound.parser';
import { VendixWhatsappInboundQueue } from './vendix-whatsapp-inbound.queue';

/** Entrada del número de Vendix, aparte de la de las tiendas. */
@Injectable()
export class VendixWhatsappWebhookService {
  constructor(
    private readonly config: VendixWhatsappConfigService,
    private readonly queue: VendixWhatsappInboundQueue,
  ) {}

  async verify(mode?: string, token?: string, challenge?: string): Promise<string> {
    const { verify_token } = await this.config.runtime();
    if (mode === 'subscribe' && verify_token && token && safeEqual(token, verify_token)) {
      return challenge ?? '';
    }
    throw new ForbiddenException('Token de verificación inválido');
  }

  /** Sin firma válida no se procesa nada, en ningún ambiente. */
  async ingest(payload: unknown, raw_body?: string | Buffer, signature?: string) {
    const { app_secret, phone_number_id, waba_id, assistant_enabled } = await this.config.runtime();
    if (!app_secret || !phone_number_id || !raw_body || !signature) {
      throw new ForbiddenException('Firma Meta requerida');
    }
    const expected = `sha256=${createHmac('sha256', app_secret).update(raw_body).digest('hex')}`;
    if (!safeEqual(signature, expected)) throw new ForbiddenException('Firma Meta inválida');
    await this.queue.enqueue(parseWebhook(payload, { phone_number_id, waba_id, assistant: assistant_enabled }));
    return { received: true };
  }
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}
