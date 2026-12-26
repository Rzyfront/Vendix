import { Inject, Injectable, Optional } from '@nestjs/common';
import type { template_channel_enum } from '@prisma/client';
import { EmailService } from '../../../../email/email.service';
import { EmailBrandingService } from '../../../../email/services/email-branding.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { NoticeLinksService, NOTICE_LINK_DAYS, type NoticeLinkPayload } from './notice-links.service';
import {
  NOTICE_CONFIRMATION_TEMPLATE,
  escapeHtml,
  noticeEmailHtml,
} from './notice-messages';
import type { ExternalNoticeProvider, NoticeContent } from './notice-provider.registry';
import { VendixWhatsappNoticeChannel, type VendixNoticeDestination } from './vendix-whatsapp-notice.channel';
import {
  NOTICE_WHATSAPP_CHANNEL,
  type NoticeWhatsappChannel,
  type NoticeWhatsappResult,
} from './notice-whatsapp.channel';

export interface NoticeSendTarget {
  store_id: number;
  recipient_id: number;
  channel: template_channel_enum;
  address: string;
  /** Por el WhatsApp de Vendix y no por el de la tienda. */
  vendix?: VendixNoticeDestination;
}

/**
 * Arma y manda un mensaje a UN destinatario externo. No decide si debe salir:
 * eso lo resuelven antes `NoticeDeliveriesService` (flujo, confirmación, quién
 * puede verlo) y `NoticeRecipientsService` (confirmación y prueba).
 */
@Injectable()
export class NoticeSenderService {
  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly email: EmailService,
    private readonly branding: EmailBrandingService,
    private readonly links: NoticeLinksService,
    @Inject(NOTICE_WHATSAPP_CHANNEL) private readonly whatsapp: NoticeWhatsappChannel,
    @Optional() private readonly vendix?: VendixWhatsappNoticeChannel,
  ) {}

  /** El aviso con su contenido; `link` abre el detalle. */
  async sendNotice(
    provider: ExternalNoticeProvider,
    target: NoticeSendTarget,
    content: NoticeContent,
    link: NoticeLinkPayload,
    options: { test?: boolean } = {},
  ): Promise<NoticeWhatsappResult> {
    if (target.vendix) {
      const reference = `notice:${provider.flow_key}:${link.kind}:${link.id}`;
      return this.vendix
        ? this.vendix.send({
            store_id: target.store_id,
            to: target.address,
            destination: target.vendix,
            provider,
            content,
            // Cada prueba es un mensaje nuevo; un envío real nunca sale dos veces.
            reference: options.test ? `${reference}:${Date.now()}` : reference,
            test: options.test === true,
          })
        : { sent: false, retryable: false, error: 'El WhatsApp de Vendix no está disponible.' };
    }
    const stop = this.stopLink(target);
    if (target.channel === 'whatsapp') {
      return this.whatsapp.send({
        store_id: target.store_id,
        to: target.address,
        template: provider.whatsapp_template,
        variables: content.whatsapp_variables,
        button_tokens: [this.links.token(link), this.links.token(stop)],
        reference: `notice:${provider.flow_key}:${link.kind}:${link.id}`,
      });
    }
    const subject = options.test ? `Prueba · ${content.subject}` : content.subject;
    const { store_name, color } = await this.store(target.store_id);
    const result = await this.email.sendEmailWithAttachments(
      target.address,
      subject,
      noticeEmailHtml({
        store_name,
        color,
        title: subject,
        body_html: content.summary_html,
        button: { label: 'Ver detalle', url: this.links.url(link) },
        stop_url: this.links.url(stop),
      }),
      content.attachments,
      `${content.text}\n\nVer detalle: ${this.links.url(link)}\nDejar de recibir: ${this.links.url(stop)}`,
    );
    return this.emailResult(result);
  }

  /** «¿Quieres recibir…?», lo único que le llega a una dirección sin confirmar. */
  async sendConfirmation(
    provider: ExternalNoticeProvider,
    target: NoticeSendTarget,
    options: { by_whatsapp?: boolean } = {},
  ): Promise<NoticeWhatsappResult> {
    const confirm: NoticeLinkPayload = {
      kind: 'confirm',
      store_id: target.store_id,
      id: target.recipient_id,
    };
    const stop = this.stopLink(target);
    const { store_name, color } = await this.store(target.store_id);
    if (target.channel === 'whatsapp') {
      return this.whatsapp.send({
        store_id: target.store_id,
        to: target.address,
        template: NOTICE_CONFIRMATION_TEMPLATE,
        variables: [store_name, provider.what],
        button_tokens: [this.links.token(confirm), this.links.token(stop)],
        reference: `notice:${provider.flow_key}:confirm:${target.recipient_id}`,
      });
    }
    const title = `${store_name} quiere enviarte ${provider.what}`;
    const note = `Confirma para empezar a recibirlo ${options.by_whatsapp ? 'por WhatsApp' : 'en este correo'}. El enlace vence en ${NOTICE_LINK_DAYS} días.`;
    const result = await this.email.sendEmail(
      target.address,
      title.replace(/\s+/g, ' '),
      noticeEmailHtml({
        store_name,
        color,
        title,
        body_html: `<p style="margin:0">${escapeHtml(note)}</p>`,
        button: { label: 'Confirmar', url: this.links.url(confirm) },
        stop_url: this.links.url(stop),
      }),
      `${title}\n\n${note}\n\nConfirmar: ${this.links.url(confirm)}\nNo recibir: ${this.links.url(stop)}`,
    );
    return this.emailResult(result);
  }

  private stopLink(target: NoticeSendTarget): NoticeLinkPayload {
    return { kind: 'stop', store_id: target.store_id, id: target.recipient_id };
  }

  private emailResult(result: { success: boolean; messageId?: string } | undefined): NoticeWhatsappResult {
    return result?.success
      ? { sent: true, retryable: false, provider_message_id: result.messageId?.slice(0, 191) }
      : { sent: false, retryable: true, error: 'El correo no se pudo enviar.' };
  }

  private async store(store_id: number): Promise<{ store_name: string; color: string | null }> {
    const [store, branding] = await Promise.all([
      this.prisma.stores.findUnique({ where: { id: store_id }, select: { name: true } }),
      this.branding.getStoreBranding(store_id),
    ]);
    return {
      store_name: store?.name?.replace(/\s+/g, ' ').trim() || 'Vendix',
      color: branding?.secondary_color ?? null,
    };
  }
}
