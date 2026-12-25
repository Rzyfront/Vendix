import { createHash } from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { platform_whatsapp_links } from '@prisma/client';
import {
  looksLikeAmount,
  readChoice,
  soundsLikeApproval,
} from '../../domains/store/vendix-whatsapp-assistant/assistant-commands';
import { applyNoticeWhatsappStatus } from '../../domains/store/notifications/external/notice-delivery-status';
import { GlobalPrismaService } from '../../prisma/services/global-prisma.service';
import {
  ASSISTANT_QUESTIONS_PER_HOUR,
  INVALID_CODES_PER_HOUR,
  LINK_CANCEL_HOURS,
  expiredAmount,
} from '../vendix-whatsapp.constants';
import { VendixWhatsappAccessService } from '../assistant/vendix-whatsapp-access.service';
import { VendixWhatsappAssistantQueue } from '../assistant/vendix-whatsapp-assistant.queue';
import { VendixWhatsappLinksService, WhatsappSender } from '../links/vendix-whatsapp-links.service';
import { VendixWhatsappSenderService } from '../sender/vendix-whatsapp-sender.service';
import { VendixWhatsappTemplatesService } from '../templates/vendix-whatsapp-templates.service';
import { VendixWhatsappUsageService } from '../usage/vendix-whatsapp-usage.service';
import { VendixWhatsappInboundJob } from './vendix-whatsapp-inbound.types';

type MessageJob = Extract<VendixWhatsappInboundJob, { type: 'message' }>;
type StatusJob = Extract<VendixWhatsappInboundJob, { type: 'status' }>;

const HOUR_MS = 3_600_000;
/** Estados que cada aviso de Meta puede reemplazar: nunca retrocede. */
const STATUS_FROM = {
  sent: ['sending'],
  delivered: ['sending', 'sent'],
  read: ['sending', 'sent', 'delivered'],
  failed: ['sending', 'sent'],
} as const;

const TEXT = {
  hidden_phone:
    'No podemos ver tu número. Permite que Vendix lo vea en la privacidad de WhatsApp y envía otra vez el código.',
  invalid_code:
    'Ese código no sirve: ya se usó o venció. Genera otro en Vendix, en Mis notificaciones.',
  unknown:
    'Hola. Este es el WhatsApp de Vendix. Para recibir tus avisos, entra a Vendix y conecta tu celular en Mis notificaciones.',
  linked:
    'Por aquí recibes tus avisos de Vendix. Escribe BAJA para no recibirlos, ALTA para volver a recibirlos o DESVINCULAR para desconectar este celular.',
  stopped:
    'Listo, no recibirás más avisos por WhatsApp. Tus correos y la campana de Vendix siguen igual. Escribe ALTA para volver a recibirlos.',
  started: 'Listo, vuelves a recibir tus avisos por WhatsApp. Escribe BAJA cuando quieras parar.',
  unlinked: 'Listo, este celular ya no está conectado a Vendix.',
  too_many: 'Llevas muchas preguntas en poco tiempo. Vuelve a escribirme en una hora.',
  approval_cancelled: 'Listo, no se aplicó nada.',
  approval_expired: 'Ese cambio ya había vencido y no se aplicó nada. Este celular sigue conectado.',
  cancelled: 'Listo, este celular no se conectará a esa cuenta.',
};

/**
 * Mensajes al número de Vendix. Nunca crea clientes ni conversaciones: no usa
 * ninguna tabla del CRM (S2). BAJA y DESVINCULAR se cumplen aunque el canal
 * esté apagado; sin canal, solo falta la respuesta.
 */
@Injectable()
export class VendixWhatsappInboundService {
  private readonly logger = new Logger(VendixWhatsappInboundService.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly links: VendixWhatsappLinksService,
    private readonly sender: VendixWhatsappSenderService,
    private readonly templates: VendixWhatsappTemplatesService,
    private readonly usage: VendixWhatsappUsageService,
    private readonly access: VendixWhatsappAccessService,
    private readonly assistant: VendixWhatsappAssistantQueue,
  ) {}

  /** `false`: un estado cuyo mensaje aún no está guardado. */
  async process(job: VendixWhatsappInboundJob, is_retry: boolean): Promise<boolean> {
    if (job.type === 'template') {
      await this.templates.applyMetaUpdate(job);
      return true;
    }
    if (job.type === 'status') return this.applyStatus(job);
    await this.handleMessage(job, is_retry);
    return true;
  }

  private async handleMessage(job: MessageJob, is_retry: boolean): Promise<void> {
    const sender_key = senderKey(job.from);
    const { count } = await this.prisma.platform_whatsapp_messages.createMany({
      data: [
        {
          direction: 'inbound',
          provider_message_id: job.message_id,
          sender_key,
          kind: `in:${job.intent.kind}`,
          status: 'received',
        },
      ],
      skipDuplicates: true,
    });
    // Meta repitió la entrega de un mensaje ya atendido.
    if (count === 0 && !is_retry) return;

    if (job.intent.kind === 'code') return this.handleCode(job, job.intent.code_hash, sender_key);

    const link = await this.links.findBySender(job.from);
    switch (job.intent.kind) {
      case 'cancel':
      case 'not_me': {
        const cancelled = await this.links.cancelByPhone(job.from);
        if (link && job.intent.kind === 'not_me') await this.links.close(link, 'not_me', null);
        else if (!cancelled) {
          // Con un cambio por aprobar, CANCELAR es para ese cambio.
          const closed = link && (await this.cancelApproval(link));
          if (closed) return this.answer(job, closed, TEXT[closed], link);
          // La otra persona ya tocó «Sí, es mío»: CANCELAR deshace esa conexión.
          if (!link || Date.now() - link.created_at.getTime() > LINK_CANCEL_HOURS * HOUR_MS) {
            return this.help(job, link, sender_key);
          }
          await this.links.close(link, 'not_me', null);
          return this.answer(job, 'unlinked', TEXT.unlinked, link);
        }
        return this.answer(job, 'cancelled', TEXT.cancelled, link);
      }
      case 'stop':
        await this.links.cancelByPhone(job.from);
        if (!link) return this.help(job, null, sender_key);
        await this.links.changeReceiving(link, false, 'whatsapp');
        return this.answer(job, 'stopped', TEXT.stopped, link);
      case 'start':
        if (!link) return this.help(job, null, sender_key);
        await this.links.changeReceiving(link, true, 'whatsapp');
        return this.answer(job, 'started', TEXT.started, link);
      case 'unlink':
        await this.links.cancelByPhone(job.from);
        if (!link) return this.help(job, null, sender_key);
        await this.links.close(link, 'chat', link.user_id);
        return this.answer(job, 'unlinked', TEXT.unlinked, link);
      default:
        if (link && (await this.ask(job, link, sender_key))) return;
        return this.help(job, link, sender_key);
    }
  }

  /** También uno que venció sin respuesta: CANCELAR era para él, no para el celular. */
  private async cancelApproval(
    link: platform_whatsapp_links,
  ): Promise<'approval_cancelled' | 'approval_expired' | null> {
    const now = new Date();
    const close = async (expires_at: { gt: Date } | { lte: Date }) => {
      const { count } = await this.prisma.platform_whatsapp_approvals.updateMany({
        where: { link_id: link.id, status: { in: ['pending', 'awaiting_amount'] }, expires_at },
        data: { status: 'cancelled', finished_at: now },
      });
      return count > 0;
    };
    if (await close({ gt: now })) return 'approval_cancelled';
    return (await close({ lte: now })) ? 'approval_expired' : null;
  }

  /**
   * Responde a un cambio ya propuesto: un botón suyo, el valor o un «sí». No es
   * una pregunta, no llega a la IA y no gasta el límite por hora.
   */
  private async answersApproval({ input }: MessageJob, link: platform_whatsapp_links): Promise<boolean> {
    if (input?.type === 'choice') {
      const choice = readChoice(input.id);
      if (choice?.kind === 'mcp_approve' || choice?.kind === 'mcp_discard') {
        return (
          !!link.user_id &&
          (await this.prisma.mcp_change_requests.count({ where: { id: choice.id, user_id: link.user_id } })) > 0
        );
      }
      if (choice?.kind !== 'approve' && choice?.kind !== 'discard') return false;
      return (
        (await this.prisma.platform_whatsapp_approvals.count({ where: { id: choice.id, link_id: link.id } })) > 0
      );
    }
    if (input?.type !== 'text') return false;
    const says_yes = soundsLikeApproval(input.text);
    if (!says_yes && !looksLikeAmount(input.text)) return false;
    const now = new Date();
    const open = await this.prisma.platform_whatsapp_approvals.count({
      where: {
        link_id: link.id,
        OR: [
          { status: { in: says_yes ? ['pending', 'awaiting_amount'] : ['awaiting_amount'] }, expires_at: { gt: now } },
          // El valor llegó tarde: se le dice que venció.
          ...(says_yes ? [] : [expiredAmount(now)]),
        ],
      },
    });
    return open > 0;
  }

  /**
   * Una pregunta de quien puede hacerlas pasa a su propia cola. `false`: quien
   * escribe no puede preguntar y recibe la guía de siempre.
   */
  private async ask(
    job: MessageJob,
    link: platform_whatsapp_links,
    sender_key: string,
  ): Promise<boolean> {
    const to = job.from.phone ?? job.from.meta_user_id;
    if (!job.input || !to || !link.user_id) return false;
    if ((await this.access.storesFor(link.user_id)).length === 0) return false;
    if (await this.answersApproval(job, link)) {
      await this.prisma.platform_whatsapp_messages.updateMany({
        where: { provider_message_id: job.message_id },
        data: { kind: 'in:approval' },
      });
      await this.assistant.enqueue({ message_id: job.message_id, link_id: link.id, to, input: job.input });
      return true;
    }
    const since = new Date(Date.now() - HOUR_MS);
    const [asked, warned] = await Promise.all([
      this.prisma.platform_whatsapp_messages.count({
        where: { sender_key, kind: 'in:ask', created_at: { gt: since } },
      }),
      this.prisma.platform_whatsapp_messages.count({
        where: { sender_key, kind: 'in:ask_limit', created_at: { gt: since } },
      }),
    ]);
    const limited = asked >= ASSISTANT_QUESTIONS_PER_HOUR;
    await this.prisma.platform_whatsapp_messages.updateMany({
      where: { provider_message_id: job.message_id },
      data: { kind: limited ? 'in:ask_limit' : 'in:ask' },
    });
    if (!limited) {
      await this.assistant.enqueue({ message_id: job.message_id, link_id: link.id, to, input: job.input });
    } else if (warned === 0) {
      await this.answer(job, 'ask_limit', TEXT.too_many, link);
    }
    return true;
  }

  private async handleCode(job: MessageJob, code_hash: string, sender_key: string): Promise<void> {
    if (!job.from.phone) return this.answer(job, 'hidden_phone', TEXT.hidden_phone, null);
    const invalid = await this.prisma.platform_whatsapp_messages.count({
      where: {
        sender_key,
        kind: 'in:code_invalid',
        created_at: { gt: new Date(Date.now() - HOUR_MS) },
      },
    });
    // Alguien probando códigos: ni se comparan ni se contestan.
    if (invalid >= INVALID_CODES_PER_HOUR) return;

    const account = await this.links.receiveCode(code_hash, job.from);
    if (!account) {
      await this.prisma.platform_whatsapp_messages.updateMany({
        where: { provider_message_id: job.message_id },
        data: { kind: 'in:code_invalid' },
      });
      return this.answer(job, 'invalid_code', TEXT.invalid_code, null);
    }
    await this.sender.reply({
      reference: `reply:${job.message_id}`.slice(0, 191),
      kind: 'confirm_in_vendix',
      to: job.from.phone,
      body: `Este WhatsApp se va a conectar a la cuenta de ${account.name} en ${account.store_name}. Vuelve a Vendix y toca «Sí, es mío». Si no fuiste tú, escribe CANCELAR.`,
      user_id: account.user_id,
      store_id: account.store_id,
    });
  }

  /** Una guía corta: cada hora si está conectado, una vez al día si no. */
  private async help(
    job: MessageJob,
    link: platform_whatsapp_links | null,
    sender_key: string,
  ): Promise<void> {
    const recent = await this.prisma.platform_whatsapp_messages.count({
      where: {
        sender_key,
        kind: 'in:helped',
        created_at: { gt: new Date(Date.now() - (link ? HOUR_MS : 24 * HOUR_MS)) },
      },
    });
    if (recent > 0) return;
    await this.prisma.platform_whatsapp_messages.updateMany({
      where: { provider_message_id: job.message_id },
      data: { kind: 'in:helped' },
    });
    await this.answer(job, 'help', link ? TEXT.linked : TEXT.unknown, link);
  }

  private async answer(
    job: MessageJob,
    kind: string,
    body: string,
    link: platform_whatsapp_links | null,
  ): Promise<void> {
    const to = job.from.phone ?? job.from.meta_user_id;
    if (!to) return;
    await this.sender.reply({
      reference: `reply:${job.message_id}`.slice(0, 191),
      kind,
      to,
      body,
      link_id: link?.id,
      user_id: link?.user_id,
    });
  }

  private async applyStatus(job: StatusJob): Promise<boolean> {
    const message = await this.prisma.platform_whatsapp_messages.findUnique({
      where: { provider_message_id: job.message_id },
    });
    if (!message) return false;
    // El cierre de caja muestra en la tienda si llegó o falló (QUI-1379).
    const matched =
      message.kind !== 'notice:cash_close_report' ||
      message.store_id === null ||
      (await applyNoticeWhatsappStatus(
        this.prisma,
        message.store_id,
        job.message_id,
        job.status,
        new Date(),
        job.retryable,
      ));
    const { count } = await this.prisma.platform_whatsapp_messages.updateMany({
      where: { id: message.id, status: { in: [...STATUS_FROM[job.status]] } },
      data: {
        status: job.status,
        ...(job.category ? { category: job.category.slice(0, 20) } : {}),
        ...(job.error ? { error: job.error.slice(0, 500) } : {}),
        ...(job.status === 'failed' ? { cost: 0 } : {}),
      },
    });
    if (count === 0) return matched;
    if (job.status === 'failed' && message.store_id && message.period_start) {
      // Meta no cobra lo que no entrega: se devuelve al cupo de la tienda.
      await this.usage.release(
        message.store_id,
        message.period_start.toISOString().slice(0, 10),
        Number(message.cost),
      );
    }
    if (job.opted_out && message.link_id) {
      const link = await this.prisma.platform_whatsapp_links.findUnique({
        where: { id: message.link_id },
      });
      if (link?.status === 'active') await this.links.changeReceiving(link, false, 'whatsapp');
    }
    if (job.category && message.category && job.category !== message.category) {
      this.logger.warn(
        `Meta charged ${message.template_name ?? message.kind} as ${job.category}, expected ${message.category}`,
      );
    }
    return matched;
  }
}

/** Huella de quien escribe: limita intentos sin guardar su celular. */
function senderKey(from: WhatsappSender): string {
  return createHash('sha256').update(from.phone ?? from.meta_user_id ?? '').digest('hex');
}
