import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { MessagingService } from '../../../../messaging/messaging.service';
import { WhatsappTemplatesService } from '../../customers/crm/templates/whatsapp-templates.service';
import { waTemplateBodyVariableCount } from '../../customers/crm/templates/whatsapp-templates';
import { connectedWhatsappChannelWhere } from '../flows/notification-flow-whatsapp';
import { NoticeLinksService } from './notice-links.service';
import type {
  NoticeWhatsappChannel,
  NoticeWhatsappMessage,
  NoticeWhatsappResult,
  NoticeWhatsappState,
  NoticeWhatsappStatus,
  NoticeWhatsappTemplate,
} from './notice-whatsapp.channel';

const RESUBMITTABLE = ['DRAFT', 'REJECTED', 'PAUSED'];

/** El número de WhatsApp que la tienda conectó, con plantillas aprobadas en él. */
@Injectable()
export class StoreWhatsappNoticeChannel implements NoticeWhatsappChannel {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly messaging: MessagingService,
    private readonly links: NoticeLinksService,
    private readonly moduleRef: ModuleRef,
  ) {}

  async status(
    store_id: number,
    templates: readonly NoticeWhatsappTemplate[],
  ): Promise<NoticeWhatsappStatus> {
    const channel = await this.channel(store_id);
    if (!channel) return { state: 'not_connected', templates: [] };
    const rows = await this.rows(store_id, channel.id, templates);
    const list = templates.map((template) => {
      const row = rows.get(template.name);
      return {
        label: template.label,
        status: !row ? 'MISSING' : row.is_active === false ? 'DISABLED' : row.status,
        rejection_reason: row?.rejection_reason ?? null,
      };
    });
    const some = (...status: string[]) => list.some((item) => status.includes(item.status));
    const state: NoticeWhatsappState = some('REJECTED')
      ? 'rejected'
      : some('MISSING', 'DRAFT', 'PAUSED', 'DISABLED')
        ? 'missing_templates'
        : list.every((item) => item.status === 'APPROVED')
          ? 'ready'
          : 'in_review';
    return { state, templates: list };
  }

  async prepare(store_id: number, templates: readonly NoticeWhatsappTemplate[]): Promise<void> {
    // Perezoso: el CRM ya importa los avisos y un import de módulo cerraría el ciclo.
    const service = this.moduleRef.get(WhatsappTemplatesService, { strict: false });
    const channel = await this.channel(store_id);
    const rows = channel ? await this.rows(store_id, channel.id, templates) : new Map();
    for (const template of templates) {
      const row = rows.get(template.name);
      if (!row) {
        const design = template.design((kind) => this.links.pageUrl(kind));
        const created = await service.create({
          design,
          // Sin datos asignados: los llena este canal, no el catálogo de clientes.
          variable_bindings: {
            header: '',
            body: Array(waTemplateBodyVariableCount(design.body.text)).fill(''),
            buttons: design.buttons.map(() => ''),
          },
        });
        await service.submit(created.id);
        continue;
      }
      if (row.is_active === false) await service.setActive(row.id, true);
      if (RESUBMITTABLE.includes(row.status)) await service.submit(row.id);
    }
  }

  async send(message: NoticeWhatsappMessage): Promise<NoticeWhatsappResult> {
    const channel = await this.channel(message.store_id);
    if (!channel) {
      return { sent: false, retryable: false, error: 'La tienda no tiene WhatsApp conectado.' };
    }
    const row = (await this.rows(message.store_id, channel.id, [message.template])).get(message.template.name);
    if (!row || row.status !== 'APPROVED' || row.is_active === false) {
      return { sent: false, retryable: false, error: 'La plantilla de WhatsApp no está aprobada.' };
    }
    const result = await this.messaging.send({
      store_id: message.store_id,
      channel: 'whatsapp',
      to: message.to,
      template: {
        name: row.name,
        language: row.language,
        variables: message.variables.map(templateValue),
        buttons: message.button_tokens.map((value, index) => ({ index, sub_type: 'url' as const, value })),
      },
      idempotency_key: message.reference,
    });
    return {
      sent: result.status === 'sent',
      provider_message_id: result.provider_message_id,
      retryable: result.retryable,
      error:
        result.status === 'sent'
          ? undefined
          : (WHATSAPP_ERROR_TEXT[result.error_code ?? ''] ?? 'WhatsApp no aceptó el mensaje.'),
    };
  }

  private channel(store_id: number) {
    return this.prisma.social_channels.findFirst({
      where: connectedWhatsappChannelWhere(store_id),
      select: { id: true },
    });
  }

  private async rows(store_id: number, channel_id: number, templates: readonly NoticeWhatsappTemplate[]) {
    const rows = await this.prisma.crm_message_templates.findMany({
      where: { store_id, social_channel_id: channel_id, name: { in: templates.map((t) => t.name) } },
      select: { id: true, name: true, language: true, status: true, is_active: true, rejection_reason: true },
    });
    return new Map(rows.map((row) => [row.name, row]));
  }
}

const WHATSAPP_ERROR_TEXT: Record<string, string> = {
  INVALID_RECIPIENT: 'El número no tiene WhatsApp o no puede recibir mensajes.',
  OPTED_OUT: 'La persona bloqueó los mensajes de este número.',
  AUTH: 'WhatsApp se desconectó. Vuelve a conectarlo.',
  CHANNEL_NOT_CONFIGURED: 'La tienda no tiene WhatsApp conectado.',
  TEMPLATE_INVALID: 'La plantilla de WhatsApp no está aprobada.',
  RATE_LIMITED: 'WhatsApp pidió esperar antes de enviar más mensajes.',
};

/** Meta rechaza variables vacías, con saltos de línea o con varios espacios. */
function templateValue(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, 200) || '-';
}
