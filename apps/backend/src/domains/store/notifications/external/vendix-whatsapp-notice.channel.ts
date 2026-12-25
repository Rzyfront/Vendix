import { Injectable, Logger } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { resolveTimezoneCascade } from '../../../../common/utils/store-timezone.util';
import { resolveUserStorePermissions } from '../../../../common/utils/user-store-permissions.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { VendixWhatsappLinksService } from '../../../../vendix-whatsapp/links/vendix-whatsapp-links.service';
import { VendixWhatsappSenderService } from '../../../../vendix-whatsapp/sender/vendix-whatsapp-sender.service';
import { VendixWhatsappStoresService } from '../../../../vendix-whatsapp/stores/vendix-whatsapp-stores.service';
import { VendixWhatsappTemplatesService } from '../../../../vendix-whatsapp/templates/vendix-whatsapp-templates.service';
import { VendixWhatsappDeliveriesJob } from '../vendix-whatsapp/vendix-whatsapp-deliveries.job';
import { quietUntil } from '../vendix-whatsapp/quiet-hours.util';
import { CASH_CLOSE_PREFERENCE } from '../vendix-whatsapp/vendix-whatsapp-notices';
import type { ExternalNoticeProvider, NoticeContent } from './notice-provider.registry';
import type { NoticeWhatsappResult } from './notice-whatsapp.channel';

/** Celular conectado al que sale un aviso por el WhatsApp de Vendix. */
export interface VendixNoticeDestination {
  user_id: number;
  link_id: number;
}

export interface VendixNoticeTarget {
  address: string;
  blocked: string | null;
  /** Horario sin mensajes de la persona: el envío espera hasta aquí. */
  wait_until: Date | null;
  vendix?: VendixNoticeDestination;
}

export const VENDIX_NOTICE_BLOCKED = {
  off: 'El WhatsApp de Vendix está apagado en la tienda.',
  not_linked: 'No tiene su celular conectado al WhatsApp de Vendix, o pidió no recibir avisos.',
  no_permission: 'No tiene permiso para ver estos valores.',
} as const;

/**
 * QUI-1380 · Otra salida del motor de QUI-1379: el número propio de Vendix,
 * solo para personal con su celular conectado. No decide a quién le toca el
 * aviso ni tiene cola: eso sigue en `NoticeDeliveriesService`.
 */
@Injectable()
export class VendixWhatsappNoticeChannel {
  private readonly logger = new Logger(VendixWhatsappNoticeChannel.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly stores: VendixWhatsappStoresService,
    private readonly links: VendixWhatsappLinksService,
    private readonly templates: VendixWhatsappTemplatesService,
    private readonly sender: VendixWhatsappSenderService,
    private readonly moduleRef: ModuleRef,
  ) {}

  /** La tienda puede elegir este canal para ese aviso. */
  async available(store_id: number, provider: ExternalNoticeProvider): Promise<boolean> {
    return (
      !!provider.vendix_whatsapp &&
      (await this.stores.isOn(store_id)) &&
      (await this.templates.isSendable(provider.vendix_whatsapp.template))
    );
  }

  async isLinked(user_id: number): Promise<boolean> {
    return (await this.links.receivingLink(user_id)) !== null;
  }

  async target(
    store_id: number,
    user_id: number,
    permission: string | undefined,
    now = new Date(),
  ): Promise<VendixNoticeTarget> {
    const blocked = (reason: string): VendixNoticeTarget => ({
      address: '',
      blocked: reason,
      wait_until: null,
    });
    if (!permission || !(await this.stores.isOn(store_id))) return blocked(VENDIX_NOTICE_BLOCKED.off);
    const granted = await resolveUserStorePermissions(this.prisma as never, user_id, store_id);
    if (!new Set(granted).has(permission)) return blocked(VENDIX_NOTICE_BLOCKED.no_permission);
    const link = await this.links.receivingLink(user_id, now);
    if (!link) return blocked(VENDIX_NOTICE_BLOCKED.not_linked);
    const [store, preference] = await Promise.all([
      this.prisma.stores.findUnique({ where: { id: store_id }, select: { timezone: true } }),
      this.prisma.platform_whatsapp_preferences.findUnique({
        where: { store_id_user_id_notice: { store_id, user_id, notice: CASH_CLOSE_PREFERENCE } },
        select: { always: true },
      }),
    ]);
    return {
      address: link.phone,
      blocked: null,
      wait_until: preference?.always
        ? null
        : quietUntil(link, resolveTimezoneCascade(store?.timezone), now),
      vendix: { user_id, link_id: link.id },
    };
  }

  /** Resumen y PDF en el mismo mensaje. */
  async send(message: {
    store_id: number;
    to: string;
    destination: VendixNoticeDestination;
    provider: ExternalNoticeProvider;
    content: NoticeContent;
    reference: string;
    test: boolean;
  }): Promise<NoticeWhatsappResult> {
    const { store_id, provider, content, destination } = message;
    const options = provider.vendix_whatsapp;
    const [file] = content.attachments;
    if (!options || !file || !(await this.templates.isSendable(options.template))) {
      return { sent: false, retryable: false, error: 'La plantilla de WhatsApp no está aprobada.' };
    }
    const store = await this.prisma.stores.findUnique({
      where: { id: store_id },
      select: { name: true },
    });
    const outcome = await this.sender.sendNotice({
      reference: message.reference,
      // `notice_test`: una prueba no tiene fila de envío que actualizar.
      kind: `${message.test ? 'notice_test' : 'notice'}:${provider.flow_key}`,
      store_id,
      user_id: destination.user_id,
      link_id: destination.link_id,
      to: message.to,
      template: options.template,
      variables: [store?.name ?? 'tu tienda', ...content.whatsapp_variables],
      path: content.admin_path ?? options.path,
      document: {
        filename: file.filename,
        content: Buffer.from(file.content as Buffer),
        mimetype: 'application/pdf',
      },
    });
    switch (outcome.status) {
      case 'sent':
      case 'duplicate':
        return { sent: true, retryable: false, provider_message_id: outcome.provider_message_id };
      case 'unknown':
        return { sent: false, retryable: false, error: 'WhatsApp no confirmó la entrega.' };
      case 'off':
        return { sent: false, retryable: false, error: VENDIX_NOTICE_BLOCKED.off };
      case 'limit':
        await this.announceLimit(store_id);
        return { sent: false, retryable: false, error: 'La tienda llegó al tope de WhatsApp del mes.' };
      case 'failed':
        this.logger.warn(`Notice ${message.reference} failed: ${outcome.error}`);
        return { sent: false, retryable: outcome.retryable, error: 'WhatsApp no aceptó el mensaje.' };
    }
  }

  /** Perezoso: la campana vive en `NotificationsModule`, que este módulo no importa. */
  private async announceLimit(store_id: number): Promise<void> {
    await this.moduleRef.get(VendixWhatsappDeliveriesJob, { strict: false }).announceLimit(store_id);
  }
}
