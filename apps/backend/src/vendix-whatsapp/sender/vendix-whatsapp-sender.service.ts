import { randomBytes } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import {
  WhatsappGraphError,
  WhatsappTemplatesGraphClient,
} from '../../domains/store/customers/crm/templates/whatsapp-templates-graph.client';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import { OutboundInteractive, OutboundTemplate, SendResult } from '../../messaging/interfaces/messaging.interface';
import { MessagingService } from '../../messaging/messaging.service';
import { MetaCloudMessagingProvider } from '../../messaging/providers/meta-cloud.provider';
import { BUTTON_LINK_TTL_DAYS } from '../vendix-whatsapp.constants';
import {
  VendixWhatsappConfigService,
  VendixWhatsappRuntime,
} from '../config/vendix-whatsapp-config.service';
import {
  SETTINGS_BUTTON_SUFFIX,
  VENDIX_WHATSAPP_TEMPLATES,
  VENDIX_WHATSAPP_TEMPLATE_LANGUAGE,
  VendixWhatsappTemplateKey,
  templateVariable,
} from '../templates/vendix-whatsapp-templates';
import { VendixWhatsappUsageService } from '../usage/vendix-whatsapp-usage.service';

export type VendixWhatsappSendOutcome =
  | { status: 'sent'; provider_message_id?: string }
  /** Meta no confirmó: pudo llegar, así que no se repite (S15). */
  | { status: 'unknown' }
  /** Ya había salido con esta referencia. */
  | { status: 'duplicate'; provider_message_id?: string }
  | { status: 'off' }
  | { status: 'limit' }
  | { status: 'failed'; retryable: boolean; error: string };

export interface VendixWhatsappNoticeMessage {
  /** Clave estable del aviso: la misma nunca sale dos veces. */
  reference: string;
  kind: string;
  store_id: number;
  user_id: number;
  link_id: number;
  to: string;
  template: VendixWhatsappTemplateKey;
  variables: string[];
  /** Pantalla de Vendix que abre «Ver detalle». */
  path: string;
  /** PDF que viaja en el mismo mensaje. */
  document?: { filename: string; content: Buffer; mimetype: string };
  /** Mensaje propio de Vendix: se mide, pero no gasta ni espera el tope de la tienda. */
  outside_store_limit?: boolean;
}

export interface VendixWhatsappReply {
  reference: string;
  kind: string;
  to: string;
  body: string;
  /** Botones o lista debajo del texto. */
  interactive?: OutboundInteractive;
  link_id?: number | null;
  user_id?: number | null;
  store_id?: number | null;
}

/**
 * Única salida del canal. Envía siempre desde el número de Vendix: no conoce
 * los canales de las tiendas ni los usa como reemplazo (S1).
 */
@Injectable()
export class VendixWhatsappSenderService {
  private readonly logger = new Logger(VendixWhatsappSenderService.name);
  private readonly provider: MetaCloudMessagingProvider;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly config: VendixWhatsappConfigService,
    private readonly usage: VendixWhatsappUsageService,
    private readonly messaging: MessagingService,
    env: ConfigService,
    private readonly graph: WhatsappTemplatesGraphClient,
  ) {
    this.provider = new MetaCloudMessagingProvider(env);
  }

  /** Aviso con plantilla: cuenta para el tope mensual de la tienda, salvo `outside_store_limit`. */
  async sendNotice(message: VendixWhatsappNoticeMessage): Promise<VendixWhatsappSendOutcome> {
    const runtime = await this.config.runtime();
    if (!runtime.enabled || !runtime.configured) return { status: 'off' };

    const period = this.usage.period();
    const cost = runtime.price_per_message;
    const link_token = randomBytes(24).toString('base64url');
    const claimed = await this.claim(message.reference, {
      kind: message.kind,
      store_id: message.store_id,
      user_id: message.user_id,
      link_id: message.link_id,
      template_name: VENDIX_WHATSAPP_TEMPLATES[message.template].name,
      category: 'UTILITY',
      link_token,
      link_path: message.path,
      link_expires_at: new Date(Date.now() + BUTTON_LINK_TTL_DAYS * 86_400_000),
    });
    if ('outcome' in claimed) return claimed.outcome;
    const { id } = claimed;

    let reserved = message.outside_store_limit === true;
    try {
      reserved ||= await this.usage.reserve(message.store_id, period, cost);
    } catch (error) {
      await this.markFailed(id, (error as Error).message);
      throw error;
    }
    if (!reserved) {
      await this.markFailed(id, 'Tope mensual de la tienda');
      return { status: 'limit' };
    }

    const charge = message.outside_store_limit
      ? { cost }
      : { store_id: message.store_id, period, cost };
    let media_id: string | undefined;
    if (message.document) {
      try {
        media_id = await this.upload(runtime, message.document);
      } catch (error) {
        // El mensaje no salió: se puede repetir sin riesgo de duplicarlo.
        return this.record(
          id,
          {
            status: 'failed',
            provider: 'meta_cloud',
            error_message: (error as Error).message,
            retryable: true,
          },
          charge,
        );
      }
    }
    const result = await this.deliver(runtime, message.to, message.store_id, id, {
      template: {
        ...(message.document
          ? {
              header_media: {
                type: 'document' as const,
                url: '',
                media_id,
                filename: message.document.filename,
              },
            }
          : {}),
        name: VENDIX_WHATSAPP_TEMPLATES[message.template].name,
        language: VENDIX_WHATSAPP_TEMPLATE_LANGUAGE,
        variables: message.variables.map((value) => templateVariable(value)),
        buttons: [
          { index: 0, sub_type: 'url', value: link_token },
          { index: 1, sub_type: 'url', value: `${link_token}${SETTINGS_BUTTON_SUFFIX}` },
        ],
      },
    });
    return this.record(id, result, charge);
  }

  /** Sube el archivo a Meta: así nunca necesita un enlace público. */
  private async upload(
    runtime: VendixWhatsappRuntime,
    file: { filename: string; content: Buffer; mimetype: string },
  ): Promise<string> {
    if (this.messaging.isDryRun()) return 'dry-run';
    if (!runtime.waba_id || !runtime.access_token || !runtime.phone_number_id) {
      throw new WhatsappGraphError('Faltan datos de Meta.');
    }
    return this.graph.uploadMessageMedia(
      {
        waba_id: runtime.waba_id,
        access_token: runtime.access_token,
        graph_version: runtime.graph_version,
      },
      runtime.phone_number_id,
      { buffer: file.content, mimetype: file.mimetype, filename: file.filename },
    );
  }

  /**
   * Respuesta a quien acaba de escribir (dentro de las 24 horas de Meta). Se
   * mide, pero no gasta el tope de avisos de la tienda. Nunca lanza.
   */
  async reply(message: VendixWhatsappReply): Promise<VendixWhatsappSendOutcome> {
    try {
      const runtime = await this.config.runtime();
      if (!runtime.enabled || !runtime.configured) return { status: 'off' };
      const claimed = await this.claim(message.reference, {
        kind: message.kind,
        store_id: message.store_id ?? null,
        user_id: message.user_id ?? null,
        link_id: message.link_id ?? null,
        category: 'SERVICE',
      });
      if ('outcome' in claimed) return claimed.outcome;
      const { id } = claimed;
      const result = await this.deliver(runtime, message.to, message.store_id ?? 0, id, {
        body: message.body,
        // Meta no acepta más de 1024 caracteres junto a los botones.
        ...(message.interactive && message.body.length <= 1024
          ? { interactive: message.interactive }
          : {}),
      });
      return await this.record(id, result, { cost: runtime.price_per_message });
    } catch (error) {
      this.logger.error(`Reply ${message.reference} failed: ${(error as Error).message}`);
      return { status: 'failed', retryable: false, error: (error as Error).message };
    }
  }

  /**
   * Reserva la referencia antes de enviar. Una fila que quedó `sending` es un
   * envío que pudo salir: no se repite, pero tampoco se da por enviado. Solo se
   * retoma la que falló con certeza, también si Meta avisó el fallo después.
   */
  private async claim(
    reference: string,
    data: Omit<Prisma.platform_whatsapp_messagesUncheckedCreateInput, 'direction' | 'status' | 'reference'>,
  ): Promise<{ id: number } | { outcome: VendixWhatsappSendOutcome }> {
    const row = { ...data, reference, direction: 'outbound' as const, status: 'sending' as const };
    const { count } = await this.prisma.platform_whatsapp_messages.createMany({
      data: [row],
      skipDuplicates: true,
    });
    if (count === 0) {
      const retaken = await this.prisma.platform_whatsapp_messages.updateMany({
        where: { reference, status: 'failed' },
        data: { ...row, provider_message_id: null, error: null, cost: 0, period_start: null },
      });
      if (retaken.count === 0) {
        const previous = await this.prisma.platform_whatsapp_messages.findUnique({
          where: { reference },
          select: { status: true, provider_message_id: true },
        });
        return {
          outcome:
            !previous || previous.status === 'sending'
              ? { status: 'unknown' }
              : { status: 'duplicate', provider_message_id: previous.provider_message_id ?? undefined },
        };
      }
    }
    return this.prisma.platform_whatsapp_messages.findUniqueOrThrow({
      where: { reference },
      select: { id: true },
    });
  }

  private async deliver(
    runtime: VendixWhatsappRuntime,
    to: string,
    store_id: number,
    id: number,
    content: { template: OutboundTemplate } | { body: string; interactive?: OutboundInteractive },
  ): Promise<SendResult> {
    // Fuera de producción no sale nada, igual que el resto de la mensajería.
    if (this.messaging.isDryRun()) {
      this.logger.log(`[dry-run] mensaje ${id}: ${'template' in content ? content.template.name : 'respuesta'}`);
      return {
        status: 'sent',
        provider: 'console',
        provider_message_id: `dry-run-${id}-${Date.now()}`,
        retryable: false,
      };
    }
    return this.provider.send(
      { store_id, channel: 'whatsapp', to, idempotency_key: `vendix-whatsapp:${id}`, ...content },
      {
        id: 0,
        store_id,
        channel_type: 'whatsapp',
        provider: 'meta_cloud',
        phone_number_id: runtime.phone_number_id,
        waba_id: runtime.waba_id,
        access_token: runtime.access_token,
        graph_version: runtime.graph_version,
      },
    );
  }

  private async record(
    id: number,
    result: SendResult,
    charge: { cost: number; store_id?: number; period?: string },
  ): Promise<VendixWhatsappSendOutcome> {
    const charged = {
      cost: charge.cost,
      period_start: charge.period ? new Date(charge.period) : null,
    };
    if (result.status === 'sent') {
      await this.prisma.platform_whatsapp_messages.update({
        where: { id },
        data: { status: 'sent', provider_message_id: result.provider_message_id, ...charged },
      });
      return { status: 'sent', provider_message_id: result.provider_message_id };
    }
    const error = (result.error_message ?? result.error_code ?? 'unknown').slice(0, 500);
    if (isUncertain(result)) {
      await this.prisma.platform_whatsapp_messages.update({
        where: { id },
        data: { error, ...charged },
      });
      return { status: 'unknown' };
    }
    await this.markFailed(id, error);
    if (charge.store_id && charge.period) {
      await this.usage.release(charge.store_id, charge.period, charge.cost);
    }
    return { status: 'failed', retryable: result.retryable, error };
  }

  private async markFailed(id: number, error: string): Promise<void> {
    await this.prisma.platform_whatsapp_messages.update({
      where: { id },
      data: { status: 'failed', error: error.slice(0, 500), link_token: null },
    });
  }
}

/** Meta pudo aceptar el mensaje aunque no lo confirmara. */
function isUncertain(result: SendResult): boolean {
  return (
    result.error_code === 'TIMEOUT' ||
    (result.error_code === 'PROVIDER_ERROR' && !result.retryable)
  );
}
