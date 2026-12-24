import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { ChannelEncryptionService } from '../../store/integrations/channels/channel-encryption.service';
import { resolveMetaWhatsappPlatformConfig } from '../../store/integrations/channels/meta-whatsapp-platform-config.resolver';
import { CrmInboundQueue } from './inbound/crm-inbound.queue';
import { vendixWhatsappPhoneNumberId } from '../../../vendix-whatsapp/config/vendix-whatsapp-config';

@Injectable()
export class MetaWhatsappWebhookService {
  private readonly logger = new Logger(MetaWhatsappWebhookService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly configService: ConfigService,
    private readonly encryption: ChannelEncryptionService,
    private readonly inboundQueue: CrmInboundQueue,
  ) {}

  async verify(
    mode?: string,
    token?: string,
    challenge?: string,
  ): Promise<string> {
    const expectedToken = await this.getVerifyToken();

    if (mode === 'subscribe' && expectedToken && token === expectedToken) {
      return challenge || '';
    }

    throw new ForbiddenException('Token de verificación inválido');
  }

  async ingest(received: any, rawBody?: string, signature?: string) {
    await this.validateSignature(rawBody, signature);

    const payload = await this.withoutVendixNumber(received);
    if (!payload) {
      return { received: true, event_id: null, matched_channel: false, queued: false };
    }
    const eventMeta = this.extractEventMeta(payload);
    const channel = await this.findChannel(eventMeta);

    const event = await this.prisma.social_webhook_events.create({
      data: {
        store_id: channel?.store_id ?? null,
        social_channel_id: channel?.id ?? null,
        provider: 'meta_cloud',
        event_type: eventMeta.event_type,
        provider_message_id: eventMeta.provider_message_id,
        payload,
        processing_status: 'received',
      },
    });

    // The raw event is the durable inbox; processing happens in the
    // crm-inbound worker so Meta gets its 200 fast. If Redis is down this
    // throws, Meta retries the delivery and the worker stays idempotent.
    await this.inboundQueue.enqueue(event.id);

    return {
      received: true,
      event_id: event.id,
      matched_channel: Boolean(channel),
      queued: true,
    };
  }

  /**
   * QUI-1380: el número propio de Vendix tiene su entrada aparte. Si Meta manda
   * aquí uno de sus eventos se descarta, para que el personal nunca aparezca
   * como cliente de una tienda. Se compara el número y no la cuenta (WABA): el
   * número del CRM de Vendix puede compartirla. `null` = no queda nada.
   */
  private async withoutVendixNumber(payload: any): Promise<any> {
    const own = await vendixWhatsappPhoneNumberId(this.prisma);
    if (!own || !Array.isArray(payload?.entry)) return payload;
    let dropped = 0;
    const entry = payload.entry
      .map((item: any) => {
        if (!Array.isArray(item?.changes)) return item;
        const changes = item.changes.filter(
          (change: any) => change?.value?.metadata?.phone_number_id !== own,
        );
        dropped += item.changes.length - changes.length;
        return { ...item, changes };
      })
      .filter((item: any) => !Array.isArray(item?.changes) || item.changes.length > 0);
    if (dropped === 0) return payload;
    this.logger.warn(`Dropped ${dropped} change(s) of the Vendix number from the store webhook`);
    return entry.length > 0 ? { ...payload, entry } : null;
  }

  private async validateSignature(rawBody?: string, signature?: string) {
    const appSecret = await this.getAppSecret();
    if (!appSecret) {
      // Production never accepts unsigned events (PLAN-CRM §4.8, §6).
      if (this.configService.get<string>('NODE_ENV') === 'production') {
        this.logger.error(
          'Meta webhook rejected: no app_secret configured in production',
        );
        throw new ForbiddenException('Firma Meta no configurada');
      }
      this.logger.warn(
        'Meta webhook accepted without signature check: no app_secret configured',
      );
      return;
    }

    if (!rawBody || !signature) {
      throw new ForbiddenException('Firma Meta requerida');
    }

    const expected = `sha256=${createHmac('sha256', appSecret)
      .update(rawBody, 'utf8')
      .digest('hex')}`;

    const receivedBuffer = Buffer.from(signature, 'utf8');
    const expectedBuffer = Buffer.from(expected, 'utf8');

    if (
      receivedBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(receivedBuffer, expectedBuffer)
    ) {
      throw new ForbiddenException('Firma Meta inválida');
    }
  }

  private async findChannel(eventMeta: {
    phone_number_id?: string | null;
    waba_id?: string | null;
  }) {
    if (!eventMeta.phone_number_id && !eventMeta.waba_id) return null;
    const orFilters: Record<string, string>[] = [];
    if (eventMeta.phone_number_id) {
      orFilters.push({ phone_number_id: eventMeta.phone_number_id });
    }
    if (eventMeta.waba_id) {
      orFilters.push({ waba_id: eventMeta.waba_id });
    }

    return this.prisma.social_channels.findFirst({
      where: {
        provider: 'meta_cloud',
        channel_type: 'whatsapp',
        OR: orFilters,
      },
    });
  }

  private extractEventMeta(payload: any) {
    const firstEntry = payload?.entry?.[0];
    const firstChange = firstEntry?.changes?.[0];
    const value = firstChange?.value ?? {};
    const firstMessage = value.messages?.[0];
    const firstStatus = value.statuses?.[0];
    const phone_number_id = value.metadata?.phone_number_id ?? null;
    const waba_id = firstEntry?.id ?? null;

    const event_type = firstMessage
      ? `message.${firstMessage.type || 'unknown'}`
      : firstStatus
        ? `status.${firstStatus.status || 'unknown'}`
        : firstChange?.field || 'unknown';

    return {
      event_type,
      provider_message_id: firstMessage?.id || firstStatus?.id || null,
      phone_number_id,
      waba_id,
    };
  }

  private async getVerifyToken(): Promise<string | null> {
    return (await this.getPlatformConfig()).verify_token;
  }

  private async getAppSecret(): Promise<string | null> {
    return (await this.getPlatformConfig()).app_secret;
  }

  private getPlatformConfig() {
    return resolveMetaWhatsappPlatformConfig(
      this.prisma,
      this.configService,
      this.encryption,
    );
  }
}
