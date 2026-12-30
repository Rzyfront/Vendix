import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { crm_message_templates, Prisma } from '@prisma/client';
import { normalizeEmail } from '@common/utils/email.util';
import { MessagingService } from '../../../../messaging/messaging.service';
import type { MessagingErrorCode } from '../../../../messaging/interfaces/messaging.interface';
import { isOptOutKeyword } from '../../../../messaging/utils/opt-out-keywords.util';
import { normalizeE164 } from '../../../../messaging/utils/sms.util';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { CrmUnsubscribeService } from '../../customers/crm/campaigns/crm-unsubscribe.service';
import { applyPendingOptOuts } from '../../customers/crm/contact-link/link-conversation';
import {
  buildWaTemplateSendParameters,
  fromWaTemplateComponents,
  waTemplateSendBlocker,
} from '../../customers/crm/templates/whatsapp-templates';
import { waTemplateStoredFiles } from '../../template-flows/carousel-media';
import { safeReason } from '../passes/pass-platform';
import type { NoticeStore } from './loyalty-notice-planner.service';
import type { MessageChannel, NoticeText } from './notice-rules';

const ORIGIN = 'loyalty_notice';
/** El proveedor pudo haberlo entregado: repetirlo podría sonar dos veces. */
const MAYBE_SENT: Record<MessageChannel, ReadonlySet<MessagingErrorCode>> = {
  whatsapp: new Set(['TIMEOUT', 'UNKNOWN']),
  // El correo no separa una conexión cortada de otra falla: todas llegan como `PROVIDER_ERROR`.
  email: new Set(['TIMEOUT', 'UNKNOWN', 'PROVIDER_ERROR']),
};

export interface MessageTarget {
  channel: MessageChannel;
  to: string;
  customer: { id: number; first_name: string | null };
  template: crm_message_templates | null;
}

export type MessageOutcome =
  | { status: 'sent' }
  | { status: 'opted_out' }
  | { status: 'failed'; reason: string; retry: boolean; maybe_sent: boolean };

/**
 * La plantilla de WhatsApp de los avisos: aprobada, de promociones y con dos datos, el
 * nombre y el aviso. Debe decir cómo dejar de recibirlos: el celular no está comprobado.
 * Devuelve qué le falta, o `null` si sirve.
 */
export function noticeTemplateProblem(
  template: Pick<crm_message_templates, 'status' | 'category' | 'is_active' | 'components' | 'header_media'>,
): string | null {
  if (template.status !== 'APPROVED' || !template.is_active) return 'La plantilla debe estar aprobada y activa.';
  if (template.category !== 'MARKETING') return 'La plantilla debe ser de promociones.';
  if (waTemplateSendBlocker(template.components, waTemplateStoredFiles(template.header_media))) {
    return 'Vendix no puede enviar esa plantilla.';
  }
  const { body, header_text, header_media, buttons, carousel, limited_time_offer } =
    buildWaTemplateSendParameters(template.components, [], () => null);
  const only_body = !header_text && !header_media && !buttons.length && !carousel && !limited_time_offer;
  if (!only_body || body.length !== 2) {
    return 'La plantilla debe tener solo dos datos en el texto: {{1}} el nombre y {{2}} el aviso.';
  }
  return saysHowToLeave(template.components)
    ? null
    : 'La plantilla debe decir cómo dejar de recibir los avisos. Por ejemplo: «Responde BAJA para no recibir más».';
}

/** «BAJA» en mayúsculas o «responde baja», en el texto o el pie; o el botón de Meta para salir. */
function saysHowToLeave(components: Prisma.JsonValue): boolean {
  const { body, footer, buttons } = fromWaTemplateComponents(
    { name: '', language: '', category: 'MARKETING' },
    components,
  );
  return (
    [body.text, footer?.text ?? ''].some(
      (text) =>
        /\b(BAJA|STOP|SALIR|PARAR)\b/.test(text) ||
        /\b(responde|contesta|escribe|envía|manda)\b[^.]{0,20}\b(baja|stop|salir|parar)\b/i.test(text),
    ) || buttons.some((button) => button.type === 'QUICK_REPLY' && isOptOutKeyword(button.text))
  );
}

/** Los avisos comerciales de quien no tiene la tarjeta en una billetera. */
@Injectable()
export class LoyaltyNoticeMessages {
  private readonly logger = new Logger('loyalty-notices');

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly messaging: MessagingService,
    private readonly unsubscribe: CrmUnsubscribeService,
    private readonly config: ConfigService,
  ) {}

  /** A dónde le llegaría, o por qué no. Exige haber aceptado promociones de esa tienda. */
  async target(
    db: Pick<Prisma.TransactionClient, 'store_users'>,
    store: NoticeStore,
    customer: { id: number; first_name: string | null; phone: string | null; email: string | null },
  ): Promise<MessageTarget | { skip: string }> {
    const channel = store.notices?.notice_channel as MessageChannel | null | undefined;
    if (!channel) return { skip: 'no_channel' };
    const consent = await db.store_users.findUnique({
      where: { store_id_user_id: { store_id: store.id, user_id: customer.id } },
      select: { whatsapp_consent: true, email_consent: true },
    });
    if ((channel === 'whatsapp' ? consent?.whatsapp_consent : consent?.email_consent) !== 'opted_in') return { skip: 'no_consent' };
    const template = channel === 'whatsapp' ? (store.notices?.notice_template ?? null) : null;
    if (channel === 'whatsapp' && (!template || template.store_id !== store.id || noticeTemplateProblem(template))) {
      return { skip: 'no_template' };
    }
    const to =
      channel === 'email'
        ? normalizeEmail(customer.email ?? '')
        : normalizeE164(customer.phone ?? '', this.config.get<string>('SNS_SMS_DEFAULT_COUNTRY_CODE') || '57');
    return to ? { channel, to, customer, template } : { skip: 'no_address' };
  }

  async send(
    notice: { id: number; crm_message_id: number | null },
    store: NoticeStore,
    target: MessageTarget,
    text: NoticeText,
  ): Promise<MessageOutcome> {
    const { channel, to, customer, template } = target;
    // La «BAJA» pudo quedar solo en un chat anterior.
    if (channel === 'whatsapp') {
      const left = await applyPendingOptOuts(this.prisma, store.id, [{ customer_id: customer.id, address: to }]);
      if (left.has(customer.id)) return { status: 'opted_out' };
    }
    const name = customer.first_name?.trim().split(/\s+/)[0] || 'cliente';
    const variables = [name, `${text.title}. ${text.body}`].map((value) => value.replace(/\s+/g, ' ').trim());
    const id = await this.record(notice, store.id, target, text, variables);
    const result = await this.messaging.send({
      store_id: store.id,
      channel,
      to,
      customer_id: customer.id,
      marketing: true,
      idempotency_key: String(id),
      crm_message_id: id,
      ...(template
        ? { template: { name: template.name, language: template.language, variables } }
        : {
            subject: text.title,
            body: this.unsubscribe.appendFooter(text.body, {
              store_id: store.id,
              customer_id: customer.id,
              channel: 'email',
            }),
          }),
    });
    const now = new Date();
    if (result.status === 'sent') {
      const where = { id, status: 'sending' } as const;
      const sent = { status: 'sent', sent_at: now, error_code: null, error_message: null } as const;
      try {
        await this.prisma.crm_messages.updateMany({
          where,
          data: {
            ...sent,
            provider: result.provider,
            provider_message_id: result.provider_message_id ?? null,
            ...(result.cost_amount !== undefined && { cost_amount: result.cost_amount }),
          },
        });
      } catch (error) {
        // Ya salió: el historial lo dice, aunque falte el número del proveedor.
        this.logger.warn(`Mensaje ${id} enviado, sin guardar sus datos: ${safeReason(error)}`);
        await this.prisma.crm_messages.updateMany({ where, data: sent });
      }
      return { status: 'sent' };
    }
    const code = result.error_code ?? 'UNKNOWN';
    await this.prisma.crm_messages.updateMany({
      where: { id, status: 'sending' },
      data: { status: 'failed', error_code: code, error_message: result.error_message ?? null, failed_at: now },
    });
    if (code === 'OPTED_OUT') return { status: 'opted_out' };
    const maybe_sent = MAYBE_SENT[channel].has(code);
    return { status: 'failed', reason: code, retry: result.retryable && !maybe_sent, maybe_sent };
  }

  /** Cierra los mensajes de esos avisos que quedaron a la mitad: no se sabe si llegaron. */
  async close(notice_ids: number[]): Promise<void> {
    await this.prisma.crm_messages.updateMany({
      where: { loyalty_notices: { some: { id: { in: notice_ids } } }, status: 'sending' },
      data: { status: 'failed', error_code: 'UNKNOWN', failed_at: new Date() },
    });
  }

  /** La fila de la Bandeja, igual que un envío de campaña. Un reintento usa la misma. */
  private async record(
    notice: { id: number; crm_message_id: number | null },
    store_id: number,
    { channel, to, customer, template }: MessageTarget,
    text: NoticeText,
    variables: string[],
  ): Promise<number> {
    if (notice.crm_message_id) {
      const again = await this.prisma.crm_messages.updateMany({
        where: { id: notice.crm_message_id, store_id, channel, status: 'failed' },
        data: { status: 'sending', failed_at: null },
      });
      if (again.count) return notice.crm_message_id;
    }
    const contact = { store_id, channel, contact_address: to };
    const conversation = await this.prisma.crm_conversations.upsert({
      where: { store_id_channel_contact_address: contact },
      // Cerrada: un aviso automático no llena la Bandeja; la respuesta la abre.
      create: { ...contact, customer_id: customer.id, status: 'closed', closed_at: new Date() },
      update: {},
      select: { id: true },
    });
    const { id } = await this.prisma.crm_messages.create({
      data: {
        store_id,
        conversation_id: conversation.id,
        direction: 'outbound',
        channel,
        status: 'sending',
        provider: channel === 'whatsapp' ? 'meta_cloud' : 'ses_email',
        is_automatic: true,
        origin: 'notification',
        origin_key: ORIGIN,
        origin_name: 'Tarjeta de fidelidad',
        ...(template
          ? {
              template_name: template.name,
              template_language: template.language,
              template_variables: { variables, customer_id: customer.id },
            }
          : { subject: text.title, body: text.body, to_address: to }),
      },
      select: { id: true },
    });
    await this.prisma.loyalty_notices.updateMany({ where: { id: notice.id }, data: { crm_message_id: id } });
    return id;
  }
}
